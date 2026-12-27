/*---------------------------------------------------------------------------------------------
 *  Tests for PromptInput's slash-command keyboard wiring + send/cancel
 *  behaviour. The session is a tiny stub backed by real observableValue
 *  instances so useObservable inside the component reacts to changes.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MAX_IMAGE_ORIGINAL_BYTES } from '@universe-editor/mobile-protocol'
import {
  render,
  screen,
  cleanup,
  fireEvent,
  createEvent,
  act,
  waitFor,
} from '@testing-library/react'
import type { GitGraphCommitDto, GitGraphLoadResult } from '@universe-editor/extensions-common'
import { GitGraphCommands } from '@universe-editor/extensions-common'
import * as monacoStub from 'monaco-editor'
import {
  Action2,
  Emitter,
  Event,
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  ContextKeyService,
  IDialogService,
  IEditorGroupsService,
  IEditorService,
  IFileDialogService,
  IFileSearchService,
  IFileService,
  IHostService,
  INotificationService,
  InstantiationService,
  IQuickInputService,
  IUriIdentityService,
  IWorkspaceService,
  localize2,
  MenuId,
  observableValue,
  registerAction2,
  ServiceCollection,
  URI,
  type IDisposable,
} from '@universe-editor/platform'
import type {
  ICommandService as ICommandServiceType,
  IConfigurationService as IConfigurationServiceType,
  IDialogService as IDialogServiceType,
  IEditorGroupsService as IEditorGroupsServiceType,
  IEditorService as IEditorServiceType,
  IFileDialogService as IFileDialogServiceType,
  IFileSearchService as IFileSearchServiceType,
  IFileSearchQuery,
  IFileService as IFileServiceType,
  IHostService as IHostServiceType,
  INotificationService as INotificationServiceType,
  IQuickInputService as IQuickInputServiceType,
  IQuickPickItem,
  ISettableObservable,
  IUriIdentityService as IUriIdentityServiceType,
  IWorkspace,
  IWorkspaceService as IWorkspaceServiceType,
} from '@universe-editor/platform'
import { IDocsService } from '../../../../shared/ipc/docsService.js'
import type { IDocsService as IDocsServiceType } from '../../../../shared/ipc/docsService.js'
import { ILanguageFeaturesService } from '../../../services/languageFeatures/LanguageFeaturesService.js'
import type { ILanguageFeaturesService as ILanguageFeaturesServiceType } from '../../../services/languageFeatures/LanguageFeaturesService.js'
import { IScmService } from '../../../services/extensions/ScmService.js'
import type { IScmService as IScmServiceType } from '../../../services/extensions/ScmService.js'
import { IChatContextService } from '../../../services/extensions/ChatContextService.js'
import type { IChatContextService as IChatContextServiceType } from '../../../services/extensions/ChatContextService.js'
import type {
  AcpMessage,
  AcpPendingPermission,
  AcpPendingElicitation,
  AcpPlanEntry,
  AcpSessionStatus,
  AcpToolCall,
  AcpUsage,
  IAcpSession,
  TimelineItem,
} from '../../../services/acp/session/acpSessionService.js'
import type { AvailableCommand, SessionConfigOption } from '@agentclientprotocol/sdk'
import { invalidateMentionFileCache } from '../../../services/acp/mentionFileSearch.js'
import { AcpPromptDraftCache } from '../../../services/acp/session/acpPromptDraftCache.js'
import { AcpPromptCancelledDraftStash } from '../../../services/acp/session/acpPromptCancelledDraftStash.js'
import { AcpPromptReplaceInbox } from '../../../services/acp/session/acpPromptReplaceInbox.js'
import { AcpPromptRefInbox } from '../../../services/acp/session/acpPromptRefInbox.js'
import { mentionEntryToRef, type PlacedRef } from '../../../services/acp/promptRef.js'
import type { SelectionContext } from '../../../services/acp/promptContext.js'
import { PromptInput, extractSlashQuery } from '../PromptInput.js'
import type { WidgetHandle } from '../ChatBody.js'
import { ServicesContext } from '../../useService.js'
import { IExcludeService } from '../../../services/exclude/ExcludeService.js'
import type { CollapseMode } from '../../../services/acp/session/acpChatViewStateCache.js'
import { FakeExcludeService } from '../../../services/exclude/testing/fakeExcludeService.js'
import { IFocusScopeService } from '../../../services/focus/FocusScopeService.js'
import { FakeFocusScopeService } from '../../../services/focus/testing/fakeFocusScopeService.js'
import { IAcpPromptHistoryService } from '../../../services/acp/session/acpPromptHistoryService.js'
import { IAcpSlashCommandUsageService } from '../../../services/acp/session/acpSlashCommandUsageService.js'
import { recordSlashCommandUsage } from '../../../services/acp/session/slashCommandUsage.js'
import {
  AcpChatWidgetService,
  IAcpChatWidgetService,
} from '../../../services/acp/session/acpChatWidgetService.js'
import {
  CopyAcpContextTextAction,
  CopyAcpImageAction,
  CopyAcpReferenceAction,
} from '../../../actions/agentTimelineActions.js'
import {
  ForkAgentSessionAction,
  RewindAgentSessionAction,
} from '../../../actions/agentRewindActions.js'
import { MonacoLoader } from '../../editor/monaco/MonacoLoader.js'
import { initUserDocsForTests } from '../../../services/editor/docRegistry.js'
import styles from '../agents.module.css'

type MonacoModule = Awaited<ReturnType<typeof MonacoLoader.ensureInitialized>>

const downscaleMock = vi.hoisted(() => vi.fn<(blob: Blob) => Promise<Blob>>(async (blob) => blob))
vi.mock('../../../services/acp/promptImageCompression.js', () => ({
  downscaleImage: downscaleMock,
}))

// Preload Monaco once so <PromptMonacoEditor> mounts its (stubbed) editor
// synchronously — the wrapper mounts sync when MonacoLoader.peek() is warm, so
// tests can query `acp-prompt-input` right after render like the old textarea.
beforeAll(async () => {
  await MonacoLoader.ensureInitialized()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  downscaleMock.mockReset()
  downscaleMock.mockImplementation(async (blob) => blob)
  stubFileBytes = new Uint8Array([1, 2, 3, 4])
  stubFileReportedSize = undefined
  stubFileReadSpy.mockClear()
  stubFileStatSpy.mockClear()
  notifySpy.mockClear()
  showOpenDialogSpy.mockClear()
  readClipboardImageSpy.mockClear()
  nextClipboardImage = null
  nextPick = undefined
  invalidateMentionFileCache()
  AcpPromptDraftCache._resetForTests()
  AcpPromptCancelledDraftStash._resetForTests()
  AcpPromptReplaceInbox._resetForTests()
  AcpPromptRefInbox._resetForTests()
  stubHistoryEntries.set([], undefined)
  setSlashUsage([])
  // Only the user-guide category loaded: the # panel's docs entry stays a
  // single item in these fixtures, matching the pre-category behavior.
  initUserDocsForTests({ 'zh-CN': { index: '# 指南' }, 'en-US': {} })
})

const stubFileSearch: IFileSearchServiceType = {
  _serviceBrand: undefined,
  async search(query) {
    const stats = { limitHit: false, filesWalked: 0, directoriesWalked: 0, durationMs: 0 }
    return query.matchAll ? { ...stats, relPaths: [] } : { ...stats, results: [] }
  },
} as IFileSearchServiceType

const stubWorkspaceService: IWorkspaceServiceType = {
  _serviceBrand: undefined,
  current: null,
  onDidChangeWorkspace: Event.None,
  recent: [],
  onDidChangeRecent: Event.None,
  async openFolder() {},
  async closeFolder() {},
  async clearRecent() {},
  async removeRecent() {},
} as unknown as IWorkspaceServiceType

// Returns 0 (disabled) for the confirm-length key so no confirmation dialog
// fires in tests; image limits get sane defaults so paste tests can attach.
const stubConfigurationService: IConfigurationServiceType = {
  _serviceBrand: undefined,
  get: ((key: string) => {
    if (key === 'acp.prompt.image.maxSizeMB') return 5
    if (key === 'acp.prompt.image.maxCount') return 20
    return 0
  }) as never,
  onDidChangeConfiguration: Event.None,
  update: () => Promise.resolve(),
  keys: () => [],
  inspect: () => ({ value: 0 }) as never,
} as unknown as IConfigurationServiceType

const stubDialogService: IDialogServiceType = {
  _serviceBrand: undefined,
  confirm: () => Promise.resolve({ confirmed: true, choice: 'primary' as const }),
  prompt: () => Promise.resolve(undefined),
} as unknown as IDialogServiceType

const stubHistoryEntries = observableValue<readonly string[]>('test.history', [])
const stubHistoryService: IAcpPromptHistoryService = {
  _serviceBrand: undefined,
  entries: stubHistoryEntries,
  push: () => {},
}

const stubSlashUsageEntries = observableValue<readonly string[]>('test.slashUsage', [])
const stubSlashUsageService: IAcpSlashCommandUsageService = {
  _serviceBrand: undefined,
  entries: stubSlashUsageEntries,
  record: () => {},
}

function setSlashUsage(entries: readonly string[]): void {
  act(() => {
    stubSlashUsageEntries.set(entries, undefined)
  })
}

function makeSlashUsageService(initial: readonly string[] = []) {
  const entries = observableValue<readonly string[]>('test.slashUsage', initial)
  const record = vi.fn((name: string) => {
    entries.set(recordSlashCommandUsage(entries.get(), name), undefined)
  })
  const service: IAcpSlashCommandUsageService = {
    _serviceBrand: undefined,
    entries,
    record,
  }
  return { service, entries, record }
}

const notifySpy = vi.fn()
const stubNotificationService: INotificationServiceType = {
  _serviceBrand: undefined,
  notify: notifySpy,
} as unknown as INotificationServiceType

let stubFileBytes = new Uint8Array([1, 2, 3, 4])
let stubFileReportedSize: number | undefined
const stubFileReadSpy = vi.fn(async () => stubFileBytes)
const stubFileStatSpy = vi.fn(async (resource: URI) => ({
  resource,
  isFile: true,
  isDirectory: false,
  size: stubFileReportedSize ?? stubFileBytes.byteLength,
  mtime: 0,
}))
const stubFileService: IFileServiceType = {
  _serviceBrand: undefined,
  readFile: stubFileReadSpy,
  stat: stubFileStatSpy,
} as unknown as IFileServiceType

// Host stub: readClipboardImage backs the EditContext paste fallback (the
// renderer's sync ClipboardEvent hides image bytes, so the image is read from
// the main process). `nextClipboardImage` is what it resolves with, set per test.
let nextClipboardImage: { dataBase64: string; mimeType: string; byteSize: number } | null = null
const readClipboardImageSpy = vi.fn(() => Promise.resolve(nextClipboardImage))
const stubHostService: IHostServiceType = {
  _serviceBrand: undefined,
  readClipboardImage: readClipboardImageSpy,
} as unknown as IHostServiceType

// File dialog stub: `nextPick` is what showOpenDialog resolves with (set per
// test); showOpenDialogSpy records the options it was called with.
let nextPick: URI | undefined
const showOpenDialogSpy = vi.fn()
const stubFileDialogService: IFileDialogServiceType = {
  _serviceBrand: undefined,
  showOpenDialog: (opts: unknown) => {
    showOpenDialogSpy(opts)
    return Promise.resolve(nextPick === undefined ? undefined : [nextPick])
  },
  showSaveDialog: () => Promise.resolve(undefined),
} as unknown as IFileDialogServiceType

// --- # context-popover DI stubs -------------------------------------------
// Minimal shapes for the four ContextSuggestionItem providers' constructor
// dependencies (see contextSuggestions.ts). Correctness of the providers
// themselves is covered by contextSuggestions.test.ts; here we only need
// non-throwing stand-ins so the popover's data-fetching effect can run.

const stubLanguageFeatures: ILanguageFeaturesServiceType = {
  _serviceBrand: undefined,
  getWorkspaceSymbolProviders: () => [],
} as unknown as ILanguageFeaturesServiceType

function stubRelativePathUnder(root: string, child: string): string | null {
  const normRoot = root.replace(/\\/g, '/').replace(/\/$/, '')
  const normChild = child.replace(/\\/g, '/')
  if (normChild === normRoot) return ''
  return normChild.startsWith(normRoot + '/') ? normChild.slice(normRoot.length + 1) : null
}

const stubUriIdentity: IUriIdentityServiceType = {
  _serviceBrand: undefined,
  platform: 'linux',
  isEqual: (a?: URI, b?: URI) => a?.toString() === b?.toString(),
  isEqualOrParent: (resource?: URI, parent?: URI) => {
    if (!resource || !parent) return false
    if (resource.scheme !== parent.scheme || resource.authority !== parent.authority) return false
    return stubRelativePathUnder(parent.path, resource.path) !== null
  },
  getComparisonKey: (uri: URI) => uri.toString(),
  arePathsEqual: (a?: string, b?: string) => a === b,
  getPathComparisonKey: (p: string) => p,
  relativePathUnder: stubRelativePathUnder,
  createResourceMap: () => new Map() as never,
  createResourceSet: () => new Set() as never,
} as unknown as IUriIdentityServiceType

const stubEditorGroupsService: IEditorGroupsServiceType = {
  _serviceBrand: undefined,
  groups: [],
  activeGroup: { id: 0 },
} as unknown as IEditorGroupsServiceType

const stubCommandService: ICommandServiceType = {
  _serviceBrand: undefined,
  executeCommand: async () => undefined,
} as unknown as ICommandServiceType

const stubQuickInputServiceDefault: IQuickInputServiceType = {
  _serviceBrand: undefined,
  createQuickPick: () => {
    throw new Error('createQuickPick not stubbed for this test')
  },
} as unknown as IQuickInputServiceType

function makeEditorService(): IEditorServiceType {
  return {
    _serviceBrand: undefined,
    openEditor: () => {},
    openEditors: observableValue('test.openEditors', []),
    activeEditorId: observableValue('test.activeEditorId', undefined),
    activeEditor: observableValue('test.activeEditor', undefined),
  } as unknown as IEditorServiceType
}

function makeScmService(paths: readonly string[]): IScmServiceType {
  const resources = paths.map((p) => ({ resourceUri: p, contextValue: 'M' }))
  const group = { resources: { get: () => resources } }
  const sourceControl = { rootUri: '/repo', groups: { get: () => [group] } }
  return {
    _serviceBrand: undefined,
    sourceControls: { get: () => [sourceControl] },
  } as unknown as IScmServiceType
}

function makeChatContextService(
  providers: readonly { handle: number; provider: { label: string; description?: string } }[] = [],
  item: { label: string; text: string } | undefined = undefined,
): IChatContextServiceType {
  return {
    _serviceBrand: undefined,
    onDidChangeProviders: Event.None,
    getProviders: () => providers,
    resolveItem: vi.fn(async () => item),
  } as unknown as IChatContextServiceType
}

function makeDocsService(root = '/repo/docs'): IDocsServiceType {
  return {
    _serviceBrand: undefined,
    getDocs: async () => ({}),
    getDocsRoot: async (_category: unknown) => root,
  } as unknown as IDocsServiceType
}

function makeWorkspaceService(folder: URI): IWorkspaceServiceType {
  const ws: IWorkspace = { folder, name: 'test' }
  return {
    _serviceBrand: undefined,
    current: ws,
    onDidChangeWorkspace: Event.None,
    recent: [],
    onDidChangeRecent: Event.None,
    async openFolder() {},
    async closeFolder() {},
    async clearRecent() {},
  } as unknown as IWorkspaceServiceType
}

function toRel(abs: string, rootPath: string): string {
  const norm = abs.replace(/\\/g, '/')
  if (norm.startsWith(rootPath + '/')) return norm.slice(rootPath.length + 1)
  if (norm.startsWith(rootPath)) return norm.slice(rootPath.length)
  return norm
}

function makeFileSearch(paths: readonly string[]): IFileSearchServiceType {
  return {
    _serviceBrand: undefined,
    async search(query) {
      const rootPath = query.root.fsPath.replace(/\\/g, '/').replace(/\/$/, '')
      const stats = {
        limitHit: false,
        filesWalked: paths.length,
        directoriesWalked: 1,
        durationMs: 0,
      }
      if (query.matchAll) {
        return { ...stats, relPaths: paths.map((abs) => toRel(abs, rootPath)) }
      }
      return {
        ...stats,
        results: paths.map((abs) => {
          const rel = toRel(abs, rootPath)
          return {
            resource: URI.file(abs),
            fsPath: abs,
            relativePath: rel,
            basename: rel.split('/').pop() ?? rel,
            score: 0,
          }
        }),
      }
    },
  }
}

/** `makeFileSearch` whose calls stay in flight until `resolveAll()` — lets a test
 *  interleave a focus-scope change with a walk that has not settled yet. */
function makeDeferredFileSearch(paths: readonly string[]): {
  readonly svc: IFileSearchServiceType
  resolveAll: () => void
} {
  const base = makeFileSearch(paths)
  const resolvers: Array<() => void> = []
  return {
    svc: {
      _serviceBrand: undefined,
      search(query, token) {
        return new Promise((resolve) => {
          resolvers.push(() => void base.search(query, token).then(resolve))
        })
      },
    } as IFileSearchServiceType,
    resolveAll() {
      while (resolvers.length > 0) resolvers.pop()?.()
    },
  }
}

function makeHandleRef(): { current: WidgetHandle } {
  return {
    current: {
      move: () => {},
      moveLevel: () => {},
      moveSubagent: () => {},
      scrollTimeline: () => {},
      focus: () => false,
      focusTimeline: () => false,
      jumpToPlan: () => {},
      toggleCollapse: () => {},
      cycleCollapseMode: () => {},
      expandSlotTemporarily: () => () => {},
      getFocusedText: () => undefined,
      setFocusedKey: () => {},
      getFocusedKey: () => null,
      onDidChangeFocusedKey: () => ({ dispose: () => {} }),
      isSlotCollapsed: () => false,
      onDidChangeCollapse: () => ({ dispose: () => {} }),
      toggleSlotCollapse: () => {},
      setSlotCollapsed: () => {},
      popoverSelectNext: () => {},
      popoverSelectPrev: () => {},
      popoverAccept: () => {},
      popoverHide: () => {},
      undoPromptImage: () => false,
      redoPromptImage: () => false,
      openFind: () => {},
      closeFind: () => {},
      findNext: () => {},
      findPrev: () => {},
      activateConfigEntry: () => false,
      enterCardVim: () => false,
      exitCardVim: () => {},
      isCardVimActive: () => false,
      getCardVimSelectedText: () => '',
    },
  }
}

function renderWithServices(
  node: React.ReactNode,
  opts: {
    fileSearch?: IFileSearchServiceType
    workspace?: IWorkspaceServiceType
    scm?: IScmServiceType
    docs?: IDocsServiceType
    editorService?: IEditorServiceType
    contextKeyService?: IContextKeyService
    commands?: ICommandServiceType
    quickInput?: IQuickInputServiceType
    config?: IConfigurationServiceType
    dialog?: IDialogServiceType
    focus?: IFocusScopeService
    widget?: IAcpChatWidgetService
    chatContext?: IChatContextServiceType
    slashUsage?: IAcpSlashCommandUsageService
  } = {},
) {
  const services = new ServiceCollection()
  const contextKeyService = opts.contextKeyService ?? new ContextKeyService()
  services.set(IFileSearchService, opts.fileSearch ?? stubFileSearch)
  services.set(IWorkspaceService, opts.workspace ?? stubWorkspaceService)
  services.set(IExcludeService, new FakeExcludeService())
  services.set(IFocusScopeService, opts.focus ?? new FakeFocusScopeService())
  services.set(IConfigurationService, opts.config ?? stubConfigurationService)
  services.set(IDialogService, opts.dialog ?? stubDialogService)
  services.set(IAcpPromptHistoryService, stubHistoryService)
  services.set(IAcpSlashCommandUsageService, opts.slashUsage ?? stubSlashUsageService)
  services.set(INotificationService, stubNotificationService)
  services.set(IFileService, stubFileService)
  services.set(IHostService, stubHostService)
  services.set(IFileDialogService, stubFileDialogService)
  services.set(ILanguageFeaturesService, stubLanguageFeatures)
  services.set(IUriIdentityService, stubUriIdentity)
  services.set(IEditorGroupsService, stubEditorGroupsService)
  services.set(IScmService, opts.scm ?? makeScmService([]))
  services.set(IChatContextService, opts.chatContext ?? makeChatContextService())
  services.set(IDocsService, opts.docs ?? makeDocsService())
  services.set(IEditorService, opts.editorService ?? makeEditorService())
  services.set(IContextKeyService, contextKeyService)
  services.set(ICommandService, opts.commands ?? stubCommandService)
  services.set(IQuickInputService, opts.quickInput ?? stubQuickInputServiceDefault)
  services.set(
    IAcpChatWidgetService,
    opts.widget ?? new AcpChatWidgetService(contextKeyService, stubEditorGroupsService),
  )
  const inst = new InstantiationService(services)
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <ServicesContext.Provider value={inst}>{children}</ServicesContext.Provider>
  )
  return render(node, { wrapper: Wrapper })
}

interface FakeSessionOptions {
  readonly id?: string
  readonly status?: AcpSessionStatus
  readonly commands?: readonly AvailableCommand[]
  readonly usage?: AcpUsage
  readonly imageSupported?: boolean
  readonly cwd?: string
  readonly readOnly?: boolean
  readonly forkSupported?: boolean
  readonly rewindSupported?: boolean
}

interface FakeSession extends IAcpSession {
  readonly sendPrompt: ReturnType<typeof vi.fn> & IAcpSession['sendPrompt']
  readonly cancelTurn: ReturnType<typeof vi.fn> & IAcpSession['cancelTurn']
  readonly statusObs: ISettableObservable<AcpSessionStatus>
  readonly commandsObs: ISettableObservable<readonly AvailableCommand[]>
  readonly cancelRestoreEmitter: Emitter<void>
  readonly backgroundTasksObs: ISettableObservable<number>
}

function makeSession(opts: FakeSessionOptions = {}): FakeSession {
  const statusObs = observableValue<AcpSessionStatus>('test.status', opts.status ?? 'idle')
  const backgroundTasksObs = observableValue<number>('test.btc', 0)
  const commandsObs = observableValue<readonly AvailableCommand[]>(
    'test.commands',
    opts.commands ?? [],
  )
  const messages = observableValue<readonly AcpMessage[]>('test.messages', [])
  const toolCalls = observableValue<readonly AcpToolCall[]>('test.toolCalls', [])
  const plan = observableValue<readonly AcpPlanEntry[]>('test.plan', [])
  const timeline = observableValue<readonly TimelineItem[]>('test.timeline', [])
  const permission = observableValue<AcpPendingPermission | undefined>('test.permission', undefined)
  const configOptions = observableValue<readonly SessionConfigOption[]>('test.configOptions', [])
  const collapseMode = observableValue<CollapseMode>('test.collapseMode', 'default')
  const sendPrompt = vi.fn().mockResolvedValue(undefined)
  const cancelTurn = vi.fn().mockResolvedValue(undefined)
  const cancelRestoreEmitter = new Emitter<void>()
  return {
    id: opts.id ?? 's1',
    agentId: 'fake',
    authority: undefined,
    cwd: opts.cwd,
    readOnly: opts.readOnly ?? false,
    internal: false,
    internalWritable: false,
    automation: undefined,
    automationRunDir: undefined,
    systemPromptAppend: undefined,
    sessionIdOnAgent: observableValue<string | undefined>('test.sessionIdOnAgent', opts.id ?? 's1'),
    title: 'Fake',
    messages,
    toolCalls,
    plan,
    timeline,
    status: statusObs,
    isReplayingHistory: observableValue<boolean>('test.replay', false),
    beginHistoryReplay: () => {},
    endHistoryReplay: () => {},
    suppressReplayToTimeline: () => {},
    setRetractedMessageIds: () => {},
    usage: observableValue<AcpUsage | undefined>('test.usage', opts.usage),
    pendingPermission: permission,
    pendingElicitation: observableValue<AcpPendingElicitation | undefined>('pe', undefined),
    configOptions,
    availableCommands: commandsObs,
    mcpServers: observableValue('test.mcpServers', []),
    mcpServerSelection: observableValue<readonly string[] | null>('test.mcpSel', null),
    collapseMode,
    accumulatedRunningMs: observableValue('test.arm', 0),
    runningStartedAt: observableValue<number | undefined>('test.rsa', undefined),
    backgroundTaskCount: backgroundTasksObs,
    imageSupported: observableValue<boolean>('test.imageSupported', opts.imageSupported ?? false),
    forkSupported: observableValue<boolean>('test.forkSupported', opts.forkSupported ?? false),
    rewindSupported: observableValue<boolean>(
      'test.rewindSupported',
      opts.rewindSupported ?? false,
    ),
    onDidRequireAuth: Event.None,
    onDidCancelForRestore: cancelRestoreEmitter.event,
    onDidSettlePermission: Event.None,
    onDidSettleElicitation: Event.None,
    presentPermission: () => {},
    presentElicitation: () => {},
    sendPrompt: sendPrompt as never,
    cancelTurn: cancelTurn as never,
    close: () => Promise.resolve(),
    setConfigOption: () => Promise.resolve(),
    renameTitle: () => {},
    rewindTo: () => Promise.resolve(undefined),
    requestExtMethod: () => Promise.resolve(undefined),
    setCollapseMode: (next: CollapseMode) => collapseMode.set(next, undefined),
    cycleCollapseMode: () => {},
    whenConnected: () => Promise.resolve(),
    whenConfigOptionsSettled: () => Promise.resolve(),
    isDormant: observableValue('dormant', false),
    ensureAwake: () => Promise.resolve('ready' as const),
    recoveryState: observableValue('test.recovery', undefined),
    cancelRecovery: () => {},
    retryRecovery: () => Promise.resolve(),
    isReconnecting: false,
    requestProcessRestart: () => {},
    statusObs,
    commandsObs,
    cancelRestoreEmitter,
    backgroundTasksObs,
  } satisfies FakeSession
}

/** `makeFileSearch` that records every query it was handed, so a test can assert
 *  which root — and whether any focus scope — a walk was issued with. */
function captureFileSearch(
  paths: readonly string[],
  queries: IFileSearchQuery[],
): IFileSearchServiceType {
  const base = makeFileSearch(paths)
  return {
    _serviceBrand: undefined,
    async search(query, token) {
      queries.push(query)
      return base.search(query, token)
    },
  } as IFileSearchServiceType
}

const COMMANDS: readonly AvailableCommand[] = [
  { name: 'help', description: 'help' },
  { name: 'diff', description: 'show diff', input: { hint: 'path' } },
  { name: 'clear', description: 'reset' },
]

function getTextarea(): HTMLTextAreaElement {
  return screen.getByTestId('acp-prompt-input') as HTMLTextAreaElement
}

// The stub editor's real keyboard-focus element: with `editContext: true` the
// focus host is the `native-edit-context` div, NOT the `acp-prompt-input`
// textarea (that textarea only exists in the stub as a fireEvent driver for the
// model). Focus assertions must target this element to match production.
function getFocusHost(): HTMLElement {
  const el = document.querySelector('.native-edit-context')
  if (!el) throw new Error('native-edit-context focus host not mounted')
  return el as HTMLElement
}

function setPromptHistory(entries: readonly string[]): void {
  act(() => {
    stubHistoryEntries.set(entries, undefined)
  })
}

describe('extractSlashQuery', () => {
  it('returns the substring after the leading slash', () => {
    expect(extractSlashQuery('/diff', 5)).toBe('diff')
    expect(extractSlashQuery('/', 1)).toBe('')
  })

  it('returns null when text does not start with slash', () => {
    expect(extractSlashQuery('hello', 5)).toBeNull()
    expect(extractSlashQuery(' /diff', 6)).toBeNull()
  })

  it('returns null once the caret moves past the command-name token', () => {
    expect(extractSlashQuery('/diff foo', 9)).toBeNull()
    expect(extractSlashQuery('/diff ', 6)).toBeNull()
  })

  it('keeps the command name while the caret stays inside it, even with body text', () => {
    // 已有正文，光标停在开头命令名内 → 仍返回命令名（需求：先写内容再补 `/cmd`）
    expect(extractSlashQuery('/diff review the code', 5)).toBe('diff')
    expect(extractSlashQuery('/di review the code', 3)).toBe('di')
  })
})

describe('PromptInput — topAccessory', () => {
  it('renders the accessory inside the prompt form above the composer', () => {
    const session = makeSession({ cwd: 'X:/workspace/apps' })
    renderWithServices(
      <PromptInput
        session={session}
        topAccessory={<span data-testid="top-accessory-marker">scope</span>}
      />,
      { workspace: makeWorkspaceService(URI.file('X:/workspace')) },
    )
    const form = screen.getByTestId('acp-prompt-input').closest('form')
    expect(form).not.toBeNull()
    expect(form!.contains(screen.getByTestId('top-accessory-marker'))).toBe(true)
  })

  it('renders nothing when no accessory is provided', () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    expect(screen.queryByTestId('top-accessory-marker')).toBeNull()
  })
})

describe('PromptInput — slash popover gating', () => {
  it('does not show the popover when there are no commands', () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    fireEvent.change(getTextarea(), { target: { value: '/' } })
    expect(screen.queryByTestId('acp-slash-popover')).toBeNull()
  })

  it('shows the popover when text starts with `/` and commands are available', () => {
    renderWithServices(<PromptInput session={makeSession({ commands: COMMANDS })} />)
    fireEvent.change(getTextarea(), { target: { value: '/' } })
    expect(screen.getByTestId('acp-slash-popover')).toBeTruthy()
    expect(screen.getAllByRole('option')).toHaveLength(3)
  })

  it('filters the popover as the user types after the slash', () => {
    renderWithServices(<PromptInput session={makeSession({ commands: COMMANDS })} />)
    fireEvent.change(getTextarea(), { target: { value: '/di' } })
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]?.textContent).toContain('/diff')
  })

  it('hides the popover once the caret leaves the command token', () => {
    renderWithServices(<PromptInput session={makeSession({ commands: COMMANDS })} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/diff' } })
    ta.setSelectionRange(5, 5)
    fireEvent.keyUp(ta, { key: 'f' })
    expect(screen.getByTestId('acp-slash-popover')).toBeTruthy()
    // Type a trailing space and move the caret past it → user is now editing
    // the body, so the popover collapses.
    fireEvent.change(ta, { target: { value: '/diff ' } })
    ta.setSelectionRange(6, 6)
    fireEvent.keyUp(ta, { key: ' ' })
    expect(screen.queryByTestId('acp-slash-popover')).toBeNull()
  })
})

describe('PromptInput — slash popover navigation (via widget handle)', () => {
  // Navigation / accept / hide are no longer hand-rolled in onKeyDown. They are
  // real commands (gated on `acpPromptPopupVisible`) routed to the focused
  // widget, which forwards them to these handle methods. Unit tests drive the
  // handle directly since no global keybinding handler is mounted here.
  function renderWithHandle(commands: readonly AvailableCommand[] = COMMANDS) {
    const handleRef = makeHandleRef()
    const session = makeSession({ commands })
    renderWithServices(<PromptInput session={session} handleRef={handleRef} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/' } })
    return { handleRef, session, ta }
  }

  it('popoverSelectNext advances the active item, wrapping at the end', () => {
    const { handleRef } = renderWithHandle()
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-selected')).toBe('true')
    act(() => handleRef.current.popoverSelectNext())
    expect(screen.getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true')
    act(() => handleRef.current.popoverSelectNext())
    expect(screen.getAllByRole('option')[2]?.getAttribute('aria-selected')).toBe('true')
    act(() => handleRef.current.popoverSelectNext())
    // wraps back to 0
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('popoverSelectPrev moves backwards, wrapping at the start', () => {
    const { handleRef } = renderWithHandle()
    act(() => handleRef.current.popoverSelectPrev())
    expect(screen.getAllByRole('option')[2]?.getAttribute('aria-selected')).toBe('true')
  })

  it('popoverAccept inserts the active command name without submitting', () => {
    const { handleRef, session, ta } = renderWithHandle()
    act(() => handleRef.current.popoverSelectNext()) // move to /diff
    act(() => handleRef.current.popoverAccept())
    expect(ta.value).toBe('/diff ')
    expect(session.sendPrompt).not.toHaveBeenCalled()
    expect(screen.queryByTestId('acp-slash-popover')).toBeNull()
  })

  it('popoverHide dismisses the popover without clearing the input', () => {
    const handleRef = makeHandleRef()
    renderWithServices(
      <PromptInput session={makeSession({ commands: COMMANDS })} handleRef={handleRef} />,
    )
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/d' } })
    expect(screen.getByTestId('acp-slash-popover')).toBeTruthy()
    act(() => handleRef.current.popoverHide())
    expect(screen.queryByTestId('acp-slash-popover')).toBeNull()
    expect(ta.value).toBe('/d')
  })

  it('popoverAccept on `/` prepended to body text replaces only the command token', () => {
    const handleRef = makeHandleRef()
    renderWithServices(
      <PromptInput session={makeSession({ commands: COMMANDS })} handleRef={handleRef} />,
    )
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/di review the code' } })
    ta.setSelectionRange(3, 3) // caret inside `/di`
    fireEvent.keyUp(ta, { key: 'i' })
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]?.textContent).toContain('/diff')
    // Accepting replaces only the leading command token, keeping the body.
    act(() => handleRef.current.popoverAccept())
    expect(ta.value).toBe('/diff review the code')
    expect(screen.queryByTestId('acp-slash-popover')).toBeNull()
  })

  it('mouse-clicking a row inserts that command', () => {
    renderWithServices(<PromptInput session={makeSession({ commands: COMMANDS })} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/' } })
    const options = screen.getAllByRole('option')
    fireEvent.mouseDown(options[2]!)
    expect(ta.value).toBe('/clear ')
  })

  it('popoverAccept on a name that already has a leading slash does not double it', () => {
    // 部分 agent 实现会把 `/` 写进 name 字段（schema 推荐不带）。两种形态都要还原成 `/<name> `。
    const prefixed: readonly AvailableCommand[] = [{ name: '/diff', description: 'show diff' }]
    const handleRef = makeHandleRef()
    renderWithServices(
      <PromptInput session={makeSession({ commands: prefixed })} handleRef={handleRef} />,
    )
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/' } })
    act(() => handleRef.current.popoverAccept())
    expect(ta.value).toBe('/diff ')
  })

  it('popover always renders names with a leading slash regardless of fixture form', () => {
    const mixed: readonly AvailableCommand[] = [
      { name: 'help', description: 'h' },
      { name: '/diff', description: 'd' },
    ]
    renderWithServices(<PromptInput session={makeSession({ commands: mixed })} />)
    fireEvent.change(getTextarea(), { target: { value: '/' } })
    const options = screen.getAllByRole('option')
    expect(options[0]?.textContent).toContain('/help')
    expect(options[1]?.textContent).toContain('/diff')
    // 不能出现 //
    expect(options[1]?.textContent).not.toContain('//')
  })

  it('reports popover open/closed via onPopoverOpenChange', () => {
    const changes: boolean[] = []
    renderWithServices(
      <PromptInput
        session={makeSession({ commands: COMMANDS })}
        onPopoverOpenChange={(open) => changes.push(open)}
      />,
    )
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/d' } })
    expect(changes.at(-1)).toBe(true)
    fireEvent.change(ta, { target: { value: 'plain text' } })
    expect(changes.at(-1)).toBe(false)
  })

  it('steps the open popover with Ctrl+J/K while the prompt is focused', () => {
    const handleRef = makeHandleRef()
    renderWithServices(
      <PromptInput session={makeSession({ commands: COMMANDS })} handleRef={handleRef} />,
    )
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/' } })
    act(() => ta.focus())

    fireEvent.keyDown(ta, { key: 'j', ctrlKey: true })
    expect(screen.getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(ta, { key: 'j', ctrlKey: true })
    expect(screen.getAllByRole('option')[2]?.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(ta, { key: 'k', ctrlKey: true })
    expect(screen.getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(ta, { key: 'k', ctrlKey: true })
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-selected')).toBe('true')

    // Ctrl+N/P stay with the global commands and never step the suggestions.
    fireEvent.keyDown(ta, { key: 'n', ctrlKey: true })
    fireEvent.keyDown(ta, { key: 'p', ctrlKey: true })
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('leaves Ctrl+J/K alone when the popover is stale but the prompt lost focus', () => {
    const handleRef = makeHandleRef()
    renderWithServices(
      <PromptInput session={makeSession({ commands: COMMANDS })} handleRef={handleRef} />,
    )
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/' } })
    act(() => ta.focus())
    act(() => ta.blur())

    fireEvent.keyDown(document.body, { key: 'j', ctrlKey: true })
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-selected')).toBe('true')
  })
})

describe('PromptInput — submit and cancel', () => {
  it('Enter (no popover) calls sendPrompt and clears the textarea', () => {
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'hello world' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledWith('hello world', [], [], [])
    expect(ta.value).toBe('')
  })

  it('Shift+Enter inserts a newline instead of sending', () => {
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'hi' } })
    fireEvent.keyDown(ta, { key: 'Enter', shiftKey: true })
    expect(session.sendPrompt).not.toHaveBeenCalled()
  })

  it('Send button is disabled when the text is whitespace-only', () => {
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />)
    fireEvent.change(getTextarea(), { target: { value: '   ' } })
    const btn = screen.getByTestId('acp-prompt-send') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
  })

  it('shows the Stop button alongside Send while the session is running', () => {
    const session = makeSession({ status: 'running' })
    renderWithServices(<PromptInput session={session} />)
    // Send stays available so the user can dispatch a steering message.
    expect(screen.getByTestId('acp-prompt-send')).toBeTruthy()
    const cancel = screen.getByTestId('acp-prompt-cancel')
    fireEvent.click(cancel)
    expect(session.cancelTurn).toHaveBeenCalledTimes(1)
  })

  // The prompt RPC settling is not the end of the work: a `run_in_background`
  // task keeps the session working, so Stop must survive it — dropping it left
  // the user unable to abort a session the editor had already written off.
  it('keeps the Stop button while background tasks outlive the settled turn', () => {
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />)
    expect(screen.queryByTestId('acp-prompt-cancel')).toBeNull()

    act(() => session.backgroundTasksObs.set(1, undefined))
    expect(screen.getByTestId('acp-prompt-cancel')).toBeTruthy()

    act(() => session.backgroundTasksObs.set(0, undefined))
    expect(screen.queryByTestId('acp-prompt-cancel')).toBeNull()
  })

  it('allows sending a new prompt while the session is running (mid-turn steering)', () => {
    const session = makeSession({ status: 'running' })
    renderWithServices(<PromptInput session={session} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'steer left' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledWith('steer left', [], [], [])
    expect(ta.value).toBe('')
  })

  it('does not submit on Enter while a popover is open', () => {
    // The popover's Accept command (gated on `acpPromptPopupVisible`) owns Enter
    // while open; the textarea bails out so the prompt isn't sent underneath it.
    const session = makeSession({ commands: COMMANDS })
    renderWithServices(<PromptInput session={session} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/d' } })
    expect(screen.getByTestId('acp-slash-popover')).toBeTruthy()
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).not.toHaveBeenCalled()
  })

  it('re-renders when commands arrive after mount', () => {
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />)
    fireEvent.change(getTextarea(), { target: { value: '/' } })
    expect(screen.queryByTestId('acp-slash-popover')).toBeNull()
    act(() => {
      session.commandsObs.set(COMMANDS, undefined)
    })
    expect(screen.getByTestId('acp-slash-popover')).toBeTruthy()
  })
})

describe('PromptInput — slash command recency', () => {
  it('orders the `/` list by recent usage while keeping local commands first', () => {
    const session = makeSession({ commands: COMMANDS, forkSupported: true })
    setSlashUsage(['clear', 'help'])
    renderWithServices(<PromptInput session={session} />)
    fireEvent.change(getTextarea(), { target: { value: '/' } })
    const texts = screen.getAllByRole('option').map((option) => option.textContent ?? '')
    expect(texts[0]).toContain('/fork')
    expect(texts[1]).toContain('/clear')
    expect(texts[2]).toContain('/help')
    expect(texts[3]).toContain('/diff')
  })

  it('breaks equal fuzzy scores by recent usage without overriding higher scores', () => {
    const tieCommands: readonly AvailableCommand[] = [
      { name: 'diff', description: 'show diff' },
      { name: 'doff', description: 'other' },
    ]
    const session = makeSession({ commands: tieCommands })
    setSlashUsage(['doff'])
    renderWithServices(<PromptInput session={session} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/d' } })
    expect(screen.getAllByRole('option')[0]?.textContent).toContain('/doff')

    cleanup()
    const rankedCommands: readonly AvailableCommand[] = [
      { name: 'diff', description: 'show diff' },
      { name: 'xdiff', description: 'other' },
    ]
    const rankedSession = makeSession({ commands: rankedCommands })
    renderWithServices(<PromptInput session={rankedSession} />)
    fireEvent.change(getTextarea(), { target: { value: '/dif' } })
    expect(screen.getAllByRole('option')[0]?.textContent).toContain('/diff')
  })

  it('reorders a mounted input when usage changes', () => {
    const usage = makeSlashUsageService()
    const session = makeSession({ commands: COMMANDS })
    renderWithServices(<PromptInput session={session} />, { slashUsage: usage.service })
    fireEvent.change(getTextarea(), { target: { value: '/' } })
    expect(screen.getAllByRole('option')[0]?.textContent).toContain('/help')

    act(() => {
      usage.entries.set(['clear'], undefined)
    })
    expect(screen.getAllByRole('option')[0]?.textContent).toContain('/clear')
  })

  it('records a sent command with arguments using its advertised name', () => {
    const usage = makeSlashUsageService()
    const session = makeSession({ commands: COMMANDS })
    renderWithServices(<PromptInput session={session} />, { slashUsage: usage.service })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/diff now' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(usage.record).toHaveBeenCalledWith('diff')
  })

  it('records `$skill` commands with the `$` prefix intact', () => {
    const usage = makeSlashUsageService()
    const session = makeSession({
      commands: [{ name: '$build', description: 'build skill' }],
    })
    renderWithServices(<PromptInput session={session} />, { slashUsage: usage.service })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/$build now' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(usage.record).toHaveBeenCalledWith('$build')
  })

  it('does not record plain text or an unadvertised command', () => {
    const usage = makeSlashUsageService()
    const session = makeSession({ commands: COMMANDS })
    renderWithServices(<PromptInput session={session} />, { slashUsage: usage.service })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'hello' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    fireEvent.change(ta, { target: { value: '/nope now' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(usage.record).not.toHaveBeenCalled()
  })

  it('does not record when the short-message confirmation is cancelled', async () => {
    const usage = makeSlashUsageService()
    const confirmSpy = vi.fn(() => Promise.resolve({ confirmed: false }))
    const dialog = { ...stubDialogService, confirm: confirmSpy } as unknown as IDialogServiceType
    const config = {
      ...stubConfigurationService,
      get: ((key: string) => {
        if (key === 'acp.prompt.confirmShortFirstMessageLength') return 20
        if (key === 'acp.prompt.image.maxSizeMB') return 5
        if (key === 'acp.prompt.image.maxCount') return 20
        return 0
      }) as never,
    } as unknown as IConfigurationServiceType
    const session = makeSession({ commands: COMMANDS })
    renderWithServices(<PromptInput session={session} />, {
      slashUsage: usage.service,
      config,
      dialog,
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/diff please' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1))
    expect(session.sendPrompt).not.toHaveBeenCalled()
    expect(usage.record).not.toHaveBeenCalled()
  })

  it('does not record in a read-only session', () => {
    const usage = makeSlashUsageService()
    const session = makeSession({ commands: COMMANDS, readOnly: true })
    renderWithServices(<PromptInput session={session} />, { slashUsage: usage.service })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/diff now' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(usage.record).not.toHaveBeenCalled()
  })

  it('does not record editor-local commands', async () => {
    const usage = makeSlashUsageService()
    const handleRef = makeHandleRef()
    const session = makeSession({ forkSupported: true })
    const executeCommand = vi.fn().mockResolvedValue(true)
    renderWithServices(<PromptInput session={session} handleRef={handleRef} />, {
      slashUsage: usage.service,
      commands: {
        _serviceBrand: undefined,
        executeCommand,
      } as unknown as ICommandServiceType,
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '/fork' } })
    act(() => handleRef.current.popoverHide())
    fireEvent.keyDown(ta, { key: 'Enter' })
    await waitFor(() => expect(executeCommand).toHaveBeenCalledWith(ForkAgentSessionAction.ID))
    expect(usage.record).not.toHaveBeenCalled()
  })
})

describe('PromptInput — editor-local slash commands', () => {
  function renderLocal(
    opts: {
      executeCommand?: ReturnType<typeof vi.fn>
      agentCommands?: readonly AvailableCommand[]
      readOnly?: boolean
      forkSupported?: boolean
      rewindSupported?: boolean
    } = {},
  ) {
    const handleRef = makeHandleRef()
    const session = makeSession({
      forkSupported: opts.forkSupported ?? true,
      rewindSupported: opts.rewindSupported ?? true,
      ...(opts.agentCommands !== undefined ? { commands: opts.agentCommands } : {}),
      ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
    })
    const executeCommand = opts.executeCommand ?? vi.fn().mockResolvedValue(true)
    renderWithServices(<PromptInput session={session} handleRef={handleRef} />, {
      commands: {
        _serviceBrand: undefined,
        executeCommand,
      } as unknown as ICommandServiceType,
    })
    return { session, handleRef, executeCommand, ta: getTextarea() }
  }

  /** The popover owns the first Enter (accept); hide it as Escape would. */
  function dismissPopover(handleRef: { current: WidgetHandle }): void {
    act(() => handleRef.current.popoverHide())
  }

  it('lists /fork and /rewind when the session supports them', () => {
    renderLocal()
    fireEvent.change(getTextarea(), { target: { value: '/' } })
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(2)
    expect(options[0]?.textContent).toContain('/fork')
    expect(options[1]?.textContent).toContain('/rewind')
  })

  it('hides local commands for a read-only session', () => {
    renderLocal({ readOnly: true })
    fireEvent.change(getTextarea(), { target: { value: '/' } })
    expect(screen.queryByTestId('acp-slash-popover')).toBeNull()
  })

  it('merges an agent-advertised command with the same name into the local one', () => {
    renderLocal({ agentCommands: [{ name: 'fork', description: 'agent-supplied fork' }] })
    fireEvent.change(getTextarea(), { target: { value: '/fork' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
  })

  it('submits /fork through the command instead of sending it as a prompt', async () => {
    const { session, handleRef, executeCommand, ta } = renderLocal()
    fireEvent.change(ta, { target: { value: '/fork' } })
    dismissPopover(handleRef)
    fireEvent.keyDown(ta, { key: 'Enter' })

    await waitFor(() => expect(executeCommand).toHaveBeenCalledWith(ForkAgentSessionAction.ID))
    expect(session.sendPrompt).not.toHaveBeenCalled()
    expect(ta.value).toBe('')
  })

  it('submits /rewind through the command instead of sending it as a prompt', async () => {
    const { session, handleRef, executeCommand, ta } = renderLocal()
    fireEvent.change(ta, { target: { value: '/rewind' } })
    dismissPopover(handleRef)
    fireEvent.keyDown(ta, { key: 'Enter' })

    await waitFor(() => expect(executeCommand).toHaveBeenCalledWith(RewindAgentSessionAction.ID))
    expect(session.sendPrompt).not.toHaveBeenCalled()
  })

  it('restores the typed command when the action did not complete', async () => {
    const executeCommand = vi.fn().mockResolvedValue(false)
    const { session, handleRef, ta } = renderLocal({ executeCommand })
    fireEvent.change(ta, { target: { value: '/fork' } })
    dismissPopover(handleRef)
    fireEvent.keyDown(ta, { key: 'Enter' })

    await waitFor(() => expect(ta.value).toBe('/fork'))
    expect(session.sendPrompt).not.toHaveBeenCalled()
  })

  it('sends /fork with arguments as a normal prompt', () => {
    const { session, executeCommand, ta } = renderLocal()
    fireEvent.change(ta, { target: { value: '/fork explain this' } })
    fireEvent.keyDown(ta, { key: 'Enter' })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(session.sendPrompt).toHaveBeenCalledWith('/fork explain this', [], [], [])
  })

  it('sends /fork as a prompt when the agent does not support forking', () => {
    const { session, executeCommand, ta } = renderLocal({
      forkSupported: false,
      rewindSupported: false,
    })
    fireEvent.change(ta, { target: { value: '/fork' } })
    fireEvent.keyDown(ta, { key: 'Enter' })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(session.sendPrompt).toHaveBeenCalledWith('/fork', [], [], [])
  })

  it('lets the rewind backfill survive the command hand-off', async () => {
    const executeCommand = vi.fn(async (id: string) => {
      if (id === RewindAgentSessionAction.ID) {
        AcpPromptReplaceInbox.deposit('s1', { text: 'rewound turn', contexts: [] })
      }
      return true
    })
    const { handleRef, ta } = renderLocal({ executeCommand })
    fireEvent.change(ta, { target: { value: '/rewind' } })
    dismissPopover(handleRef)
    fireEvent.keyDown(ta, { key: 'Enter' })

    await waitFor(() => expect(ta.value).toBe('rewound turn'))
  })
})

describe('PromptInput — cancel restore', () => {
  it('restores the submitted text into the input when the turn is cancelled', () => {
    const session = makeSession({ status: 'running' })
    renderWithServices(<PromptInput session={session} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'hello world' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledWith('hello world', [], [], [])
    expect(ta.value).toBe('')

    act(() => session.cancelRestoreEmitter.fire())
    expect(ta.value).toBe('hello world')
  })

  it('does not overwrite fresh typing when restoring after a cancel', () => {
    const session = makeSession({ status: 'running' })
    renderWithServices(<PromptInput session={session} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'first' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    fireEvent.change(ta, { target: { value: 'new typing' } })

    act(() => session.cancelRestoreEmitter.fire())
    expect(ta.value).toBe('new typing')
    // The stashed draft is single-consume — a second cancel restores nothing.
    fireEvent.change(ta, { target: { value: '' } })
    act(() => session.cancelRestoreEmitter.fire())
    expect(ta.value).toBe('')
  })

  it('restores ref pills so a resubmission after cancel still sends its references', async () => {
    const session = makeSession({ id: 's1', status: 'running' })
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={session} handleRef={handleRef} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(['/repo/src/main.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    typeAt(ta, '@main')
    act(() => handleRef.current.popoverAccept()) // accept mention → tracked pill
    expect(ta.value).toContain('@src/main.ts')
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledTimes(1)
    expect(ta.value).toBe('')

    act(() => session.cancelRestoreEmitter.fire())
    expect(ta.value).toContain('@src/main.ts')

    // Resubmitting the restored draft hands the range-tracked ref back to
    // sendPrompt — the pill survived the cancel round-trip.
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledTimes(2)
    const [, refs] = session.sendPrompt.mock.calls[1]!
    expect(refs).toHaveLength(1)
    expect(refs[0].ref).toMatchObject({
      kind: 'file',
      label: 'src/main.ts',
      uri: URI.file('/repo/src/main.ts').toString(),
    })
  })
})

describe('PromptInput — short first message confirm', () => {
  const confirmConfig = {
    ...stubConfigurationService,
    get: ((key: string) => {
      if (key === 'acp.prompt.confirmShortFirstMessageLength') return 20
      if (key === 'acp.prompt.image.maxSizeMB') return 5
      if (key === 'acp.prompt.image.maxCount') return 20
      return 0
    }) as never,
  } as unknown as IConfigurationServiceType

  it('skips the confirm dialog for side-task sessions', async () => {
    const confirmSpy = vi.fn(() => Promise.resolve({ confirmed: false }))
    const dialog = { ...stubDialogService, confirm: confirmSpy } as unknown as IDialogServiceType
    const session = makeSession()
    renderWithServices(<PromptInput session={session} isSideTask />, {
      config: confirmConfig,
      dialog,
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'hi' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    await waitFor(() => expect(session.sendPrompt).toHaveBeenCalledWith('hi', [], [], []))
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('still confirms for regular sessions and aborts when cancelled', async () => {
    const confirmSpy = vi.fn(() => Promise.resolve({ confirmed: false }))
    const dialog = { ...stubDialogService, confirm: confirmSpy } as unknown as IDialogServiceType
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />, { config: confirmConfig, dialog })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'hi' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1))
    expect(session.sendPrompt).not.toHaveBeenCalled()
  })
})

describe('PromptInput — history navigation', () => {
  it('opens history when ArrowUp is pressed on the first visual row', () => {
    setPromptHistory(['previous prompt'])
    renderWithServices(<PromptInput session={makeSession()} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'draft' } })
    ta.setSelectionRange(5, 5)

    act(() => {
      fireEvent.keyDown(ta, { key: 'ArrowUp' })
    })

    expect(screen.getByTestId('acp-history-popover')).toBeTruthy()
  })

  it('does not open history when ArrowUp moves up within the buffer (caret below row 1)', () => {
    setPromptHistory(['previous prompt'])
    renderWithServices(<PromptInput session={makeSession()} />)
    const ta = getTextarea()
    // Two logical lines: with the caret on line 2 the editor's top-of-caret sits
    // below the first visual row, so ArrowUp is a cursor move, not history open.
    const text = 'first line\nsecond line'
    fireEvent.change(ta, { target: { value: text } })
    ta.setSelectionRange(text.length, text.length)

    fireEvent.keyDown(ta, { key: 'ArrowUp' })

    expect(screen.queryByTestId('acp-history-popover')).toBeNull()
    expect(ta.value).toBe(text)
  })

  it('keeps the history popover open when a bare cursor move fires after it opens', () => {
    // Regression: real Monaco fires a deferred cursor-position event right after
    // the history-nav setText settles. It arrives as source:'user' (outside the
    // programmatic window) but carries no text edit — treating it as typing used
    // to close the just-opened popover, so the popover flashed and vanished.
    setPromptHistory(['previous prompt'])
    renderWithServices(<PromptInput session={makeSession()} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'draft' } })
    ta.setSelectionRange(5, 5)

    act(() => {
      fireEvent.keyDown(ta, { key: 'ArrowUp' })
    })
    expect(screen.getByTestId('acp-history-popover')).toBeTruthy()

    // A cursor-only event (the stub bridges keyup → onDidChangeCursorPosition,
    // i.e. emitChange('cursor')). It must NOT close the popover.
    act(() => {
      fireEvent.keyUp(ta, { key: 'ArrowUp' })
    })
    expect(screen.getByTestId('acp-history-popover')).toBeTruthy()
  })

  it('renders newest at the bottom (nearest the input) and moves the highlight up on ArrowUp', () => {
    // The popover floats above the input, so the list grows bottom-up: oldest at
    // the top, newest at the bottom. ArrowUp (older) must move the highlight up.
    setPromptHistory(['third', 'second', 'first']) // newest-first
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={makeSession()} handleRef={handleRef} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'draft' } })
    ta.setSelectionRange(5, 5)

    act(() => {
      fireEvent.keyDown(ta, { key: 'ArrowUp' })
    })

    // Display order is oldest→newest, top→bottom.
    let options = screen.getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual(['first', 'second', 'third'])
    // Opened on the newest entry → highlight is the bottom row.
    expect(options[2]?.getAttribute('aria-selected')).toBe('true')

    // ArrowUp (older) moves the highlight visually up to the middle row.
    act(() => handleRef.current.popoverSelectPrev())
    options = screen.getAllByRole('option')
    expect(options[1]?.getAttribute('aria-selected')).toBe('true')
    expect(options[2]?.getAttribute('aria-selected')).toBe('false')

    // Once more up → the top (oldest) row.
    act(() => handleRef.current.popoverSelectPrev())
    options = screen.getAllByRole('option')
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('walks further back through history on repeated ArrowUp (via popoverSelectPrev)', () => {
    // Newest-first, as the history service stores them.
    setPromptHistory(['third', 'second', 'first'])
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={makeSession()} handleRef={handleRef} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'draft' } })
    ta.setSelectionRange(5, 5)

    // First ArrowUp opens the popover on the newest entry.
    act(() => {
      fireEvent.keyDown(ta, { key: 'ArrowUp' })
    })
    expect(screen.getByTestId('acp-history-popover')).toBeTruthy()
    expect(ta.value).toBe('third')

    // Subsequent ArrowUp is routed by the global keybinding (up, gated on
    // acpPromptPopupVisible) to popoverSelectPrev — it must step to older
    // entries, not stay stuck on the first one.
    act(() => handleRef.current.popoverSelectPrev())
    expect(ta.value).toBe('second')
    act(() => handleRef.current.popoverSelectPrev())
    expect(ta.value).toBe('first')
    // Clamp at the oldest: another Up does not wrap back to the newest.
    act(() => handleRef.current.popoverSelectPrev())
    expect(ta.value).toBe('first')
  })

  it('ArrowDown walks back toward newer entries and restores the draft below the newest', () => {
    setPromptHistory(['third', 'second', 'first'])
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={makeSession()} handleRef={handleRef} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'draft' } })
    ta.setSelectionRange(5, 5)

    act(() => {
      fireEvent.keyDown(ta, { key: 'ArrowUp' })
    })
    act(() => handleRef.current.popoverSelectPrev()) // → 'second'
    expect(ta.value).toBe('second')

    // Down (popoverSelectNext) steps back toward newer entries…
    act(() => handleRef.current.popoverSelectNext())
    expect(ta.value).toBe('third')
    // …and stepping below the newest restores the in-progress draft + closes it.
    act(() => handleRef.current.popoverSelectNext())
    expect(ta.value).toBe('draft')
    expect(screen.queryByTestId('acp-history-popover')).toBeNull()
  })

  it('accepting history keeps the selected entry and closes the popover', () => {
    setPromptHistory(['previous prompt'])
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={makeSession()} handleRef={handleRef} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'draft' } })
    ta.setSelectionRange(5, 5)

    act(() => {
      fireEvent.keyDown(ta, { key: 'ArrowUp' })
    })
    expect(ta.value).toBe('previous prompt')

    // Accept rewinds the preview to the draft, then replaces it with the entry
    // as ONE undoable edit. The stub has no undo stack, but the full-buffer
    // pushEditOperations path still has to land the exact text.
    act(() => handleRef.current.popoverAccept())

    expect(screen.queryByTestId('acp-history-popover')).toBeNull()
    expect(ta.value).toBe('previous prompt')
  })

  it('accepting uses the hovered row, not whichever preview landed last', () => {
    setPromptHistory(['third', 'second', 'first'])
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={makeSession()} handleRef={handleRef} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'draft' } })
    ta.setSelectionRange(5, 5)

    act(() => {
      fireEvent.keyDown(ta, { key: 'ArrowUp' })
    })
    expect(ta.value).toBe('third')

    // Display order is oldest→newest; moving onto the top row highlights 'first'.
    const options = screen.getAllByRole('option')
    act(() => {
      fireEvent.mouseMove(options[0]!)
    })
    expect(ta.value).toBe('first')

    act(() => handleRef.current.popoverAccept())
    expect(screen.queryByTestId('acp-history-popover')).toBeNull()
    expect(ta.value).toBe('first')
  })
})

// ---------------------------------------------------------------------------
// @-mention popover — requires a workspace + file service. Caret is set
// manually because happy-dom doesn't actually move it on `change` events.
// ---------------------------------------------------------------------------

function typeAt(ta: HTMLTextAreaElement, value: string, caret = value.length): void {
  fireEvent.change(ta, { target: { value } })
  // Force a caret position so the mention parser sees an in-progress token.
  ta.setSelectionRange(caret, caret)
  fireEvent.keyUp(ta, { key: 'a' })
}

function makeImageFile(name = 'shot.png', type = 'image/png', size = 128): File {
  const file = new File([new Uint8Array(size)], name, { type })
  // happy-dom's File doesn't always reflect byte length in `size`; force it.
  Object.defineProperty(file, 'size', { value: size })
  return file
}

function makeSizedImageFile(name = 'shot.png', type = 'image/png', size = 128): File {
  const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type })
  Object.defineProperty(file, 'size', { value: size })
  return file
}

function sizedBlob(size: number, type = 'image/webp'): Blob {
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type })
  Object.defineProperty(blob, 'size', { value: size })
  return blob
}

function pasteImage(ta: HTMLTextAreaElement, file: File): void {
  fireEvent.paste(ta, {
    clipboardData: {
      items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
      files: [file],
    },
  })
}

const FILES = ['/repo/src/main.ts', '/repo/src/index.ts', '/repo/README.md']

describe('PromptInput — @-mention popover', () => {
  it('does not open the popover when there is no workspace', async () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    typeAt(getTextarea(), '@')
    // No workspace → file scan never runs → popover collapses (loading text
    // is not shown because we gate by `mentionQuery !== null` ∧ filesLoading).
    expect(screen.queryByTestId('acp-mention-popover')).toBeNull()
  })

  it('opens the popover and lists workspace files when user types @', async () => {
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(FILES),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    // Loading state first; allow microtasks to flush so the file list lands.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(screen.getByTestId('acp-mention-popover')).toBeTruthy()
    const options = screen.getAllByRole('option')
    expect(options.length).toBeGreaterThanOrEqual(3)
  })

  it('scans the session subdirectory instead of the workspace root', async () => {
    const queries: IFileSearchQuery[] = []
    renderWithServices(<PromptInput session={makeSession({ cwd: '/repo/packages/app' })} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: captureFileSearch(['/repo/packages/app/src/inside.ts'], queries),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(queries[0]?.root.toString()).toBe(URI.file('/repo/packages/app').toString())
    expect(screen.getAllByRole('option')[0]?.textContent).toContain('inside.ts')
  })

  it('keeps the workspace root for a session rooted at the folder itself', async () => {
    const queries: IFileSearchQuery[] = []
    renderWithServices(<PromptInput session={makeSession({ cwd: '/repo' })} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: captureFileSearch(FILES, queries),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(queries[0]?.root.toString()).toBe(URI.file('/repo').toString())
    expect(screen.getAllByRole('option').length).toBeGreaterThanOrEqual(3)
  })

  it('does not apply the focus scope to a session-scoped walk', async () => {
    const queries: IFileSearchQuery[] = []
    renderWithServices(<PromptInput session={makeSession({ cwd: '/repo/packages/app' })} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: captureFileSearch(['/repo/packages/app/src/inside.ts'], queries),
      focus: new FakeFocusScopeService(['src']),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    // Focus entries are workspace-relative paths, so they cannot narrow a root
    // that is already the session's own directory.
    expect(queries[0]?.scanPaths).toBeUndefined()
  })

  it('still applies the focus scope to a root-scoped walk', async () => {
    const queries: IFileSearchQuery[] = []
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: captureFileSearch(FILES, queries),
      focus: new FakeFocusScopeService(['src']),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(queries[0]?.scanPaths).toEqual(['src'])
  })

  it('refills the listing after the focus scope switches away and back mid-walk', async () => {
    // 回归：scope 变更会清空清单，若不同时清掉"已扫描"记账，趁中间那次扫描还在飞
    // 就切回原 scope 时，记账里仍是原 scope 的旧值 → 判定"已结算"而永不重扫 ——
    // @ 列表永久为空，兜底搜索也被 complete 挡住。
    const focus = new FakeFocusScopeService(['src'])
    const deferred = makeDeferredFileSearch(FILES)
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: deferred.svc,
      focus,
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      deferred.resolveAll()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(screen.getAllByRole('option').length).toBeGreaterThanOrEqual(3)

    // 切到 lib（它的扫描仍在飞，不 resolve），随即切回 src。
    await act(async () => {
      await focus.setFolders(['lib'])
    })
    await act(async () => {
      await focus.setFolders(['src'])
    })
    await act(async () => {
      deferred.resolveAll()
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(screen.getAllByRole('option').length).toBeGreaterThanOrEqual(3)
  })

  it('does not re-walk in a tight loop when the listing search keeps rejecting', async () => {
    // 失败的扫描也要记账：否则依赖变化让 effect 立刻重跑，IPC 持续拒绝（远端断连）
    // 会变成"拒绝 → setState → 再拒绝"的紧循环。
    let calls = 0
    const fileSearch = {
      _serviceBrand: undefined,
      search: () => {
        calls++
        return Promise.reject(new Error('ipc down'))
      },
    } as unknown as IFileSearchServiceType
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch,
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(calls).toBe(1)
  })

  it('filters the file list as the user keeps typing', async () => {
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(FILES),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    typeAt(ta, '@main')
    const options = screen.getAllByRole('option')
    expect(options[0]?.textContent).toContain('main.ts')
  })

  it('accepting a mention inserts the relative path and records it for send', async () => {
    const session = makeSession()
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={session} handleRef={handleRef} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(FILES),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    typeAt(ta, '@main')
    act(() => handleRef.current.popoverAccept())
    // The accepted mention is inserted as a tracked pill (display text + space).
    expect(ta.value).toContain('@src/main.ts')
    // The popover collapses (we dismissed it on accept).
    expect(screen.queryByTestId('acp-mention-popover')).toBeNull()
    // Submitting hands the range-tracked ref to sendPrompt as the 2nd arg.
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledTimes(1)
    const [, refs] = session.sendPrompt.mock.calls[0]!
    expect(refs).toHaveLength(1)
    expect(refs[0].ref).toMatchObject({
      kind: 'file',
      label: 'src/main.ts',
      uri: URI.file('/repo/src/main.ts').toString(),
    })
  })

  it('popoverHide dismisses the mention popover without clearing the text', async () => {
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={makeSession()} handleRef={handleRef} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(FILES),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(screen.getByTestId('acp-mention-popover')).toBeTruthy()
    act(() => handleRef.current.popoverHide())
    expect(screen.queryByTestId('acp-mention-popover')).toBeNull()
    expect(ta.value).toBe('@')
  })

  it('slash popover takes precedence over mention popover while the user is still typing the slash command name', async () => {
    renderWithServices(<PromptInput session={makeSession({ commands: COMMANDS })} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(FILES),
    })
    const ta = getTextarea()
    // `/diff` has no trailing whitespace yet — slash command is still being
    // composed. Even if there were a literal `@` later, the slash popover
    // owns the buffer because extractSlashQuery() returns non-null.
    typeAt(ta, '/diff')
    expect(screen.getByTestId('acp-slash-popover')).toBeTruthy()
    expect(screen.queryByTestId('acp-mention-popover')).toBeNull()
  })

  it('falls back to a scored search for files outside a truncated listing', async () => {
    // 预热清单被截断（limitHit）：iaction.ts 不在缓存子集里，只有兜底的主进程
    // 打分搜索（带 pattern、非 matchAll）能找到它。
    const calls: Array<{ pattern: string; matchAll: boolean | undefined }> = []
    const fileSearch: IFileSearchServiceType = {
      _serviceBrand: undefined,
      async search(query) {
        calls.push({ pattern: query.pattern, matchAll: query.matchAll })
        const matchAll = query.matchAll === true
        const paths = matchAll
          ? ['/repo/src/main.ts']
          : ['/repo/deep/nested/iaction.ts'].filter((p) => p.includes(query.pattern))
        const stats = {
          limitHit: matchAll,
          filesWalked: paths.length,
          directoriesWalked: 1,
          durationMs: 0,
          ...(matchAll ? { stopReason: 'maxResults' as const } : {}),
        }
        // 截断时实现整份丢弃（omitTruncatedListing），renderer 不持有残缺子集。
        if (matchAll) return { ...stats, relPaths: [] }
        return {
          ...stats,
          results: paths.map((abs) => {
            const rel = abs.slice('/repo/'.length)
            return {
              resource: URI.file(abs),
              fsPath: abs,
              relativePath: rel,
              basename: rel.split('/').pop() ?? rel,
              score: 100,
            }
          }),
        }
      },
    }
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch,
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    typeAt(ta, '@iaction')
    // 兜底带 150ms 防抖 + 异步搜索，等它落地补进候选。
    await waitFor(() => {
      const options = screen.getAllByRole('option')
      expect(options.some((o) => o.textContent?.includes('iaction.ts'))).toBe(true)
    })
    expect(calls.some((c) => c.matchAll !== true && c.pattern === 'iaction')).toBe(true)
  })

  it('never runs the fallback search when the listing is complete', async () => {
    const calls: Array<boolean | undefined> = []
    const base = makeFileSearch(FILES)
    const fileSearch: IFileSearchServiceType = {
      _serviceBrand: undefined,
      async search(query, token) {
        calls.push(query.matchAll)
        return base.search(query, token)
      },
    }
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch,
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    typeAt(ta, '@main')
    // 给足防抖窗口：完整清单不应触发任何带 pattern 的兜底搜索。
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250))
    })
    expect(calls).toEqual([true])
  })
})

// ---------------------------------------------------------------------------
// #-context popover — structural twin of the @-mention block above. Provider
// correctness (fuzzy ranking, normalization, dedup) is already covered by
// contextSuggestions.test.ts; here we only exercise the popover's keyboard
// wiring. makeScmService gives a couple of "local change" rows and the
// default docs stub always yields one "文档" row, which together are enough
// suggestions to drive navigation without touching every provider.
// ---------------------------------------------------------------------------

describe('PromptInput — # context popover', () => {
  async function flush(): Promise<void> {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }

  it('does not open the popover when there is no workspace', () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    typeAt(getTextarea(), '#')
    expect(screen.queryByTestId('acp-context-popover')).toBeNull()
  })

  it('opens the popover and lists context suggestions when the user types #', async () => {
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      scm: makeScmService(['/repo/src/a.ts', '/repo/src/b.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    expect(screen.getByTestId('acp-context-popover')).toBeTruthy()
    // 2 local-change rows + 1 docs row + 1 "Git Commit…" row.
    expect(screen.getAllByRole('option')).toHaveLength(4)
  })

  it('popoverSelectNext/Prev move the active row across groups', async () => {
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={makeSession()} handleRef={handleRef} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      scm: makeScmService(['/repo/src/a.ts', '/repo/src/b.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-selected')).toBe('true')
    act(() => handleRef.current.popoverSelectNext())
    expect(screen.getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true')
    act(() => handleRef.current.popoverSelectPrev())
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('accepting a suggestion inserts a #label pill and records a ref for send', async () => {
    const session = makeSession()
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={session} handleRef={handleRef} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      scm: makeScmService([]),
      docs: makeDocsService('/repo/docs'),
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    expect(screen.getByTestId('acp-context-popover')).toBeTruthy()
    act(() => handleRef.current.popoverAccept())
    // DocsContextProvider's fixed label — a label WITH SPACES, the whole reason
    // for by-range tracking. Inserted as a pill (display text + trailing space).
    expect(ta.value).toContain('#Editor User Guide')
    expect(screen.queryByTestId('acp-context-popover')).toBeNull()

    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledTimes(1)
    const [, refs] = session.sendPrompt.mock.calls[0]!
    expect(refs).toHaveLength(1)
    expect(refs[0].ref).toMatchObject({
      kind: 'docs',
      label: 'Editor User Guide',
      uri: URI.file('/repo/docs/zh-CN').toString(),
      meta: { description: expect.any(String) },
    })
  })

  it('scopes local-change rows to the session directory', async () => {
    renderWithServices(<PromptInput session={makeSession({ cwd: '/repo/packages/app' })} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      scm: makeScmService(['/repo/packages/app/src/in.ts', '/repo/other/out.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    const rows = screen.getAllByRole('option').map((o) => o.textContent ?? '')
    expect(rows.some((t) => t.includes('packages/app/src/in.ts'))).toBe(true)
    expect(rows.some((t) => t.includes('other/out.ts'))).toBe(false)
    // Docs live in the app resources and the commit picker carries no path, so
    // neither is directory-scoped: 1 change + 1 docs + 1 commit.
    expect(rows).toHaveLength(3)
  })

  it('keeps every local-change row for a root-scoped session', async () => {
    renderWithServices(<PromptInput session={makeSession({ cwd: '/repo' })} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      scm: makeScmService(['/repo/packages/app/src/in.ts', '/repo/other/out.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    expect(screen.getAllByRole('option')).toHaveLength(4)
  })

  it('orders sources by item count, fewest first (docs above local changes)', async () => {
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      // 2 local-change rows vs the single docs/commit rows — the smaller
      // groups must sort ahead of the larger "local changes" group.
      scm: makeScmService(['/repo/src/a.ts', '/repo/src/b.ts']),
      docs: makeDocsService('/repo/docs'),
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(4)
    expect(options[0]?.textContent).toContain('Editor User Guide')
  })

  it('popoverHide dismisses the # popover without clearing the text', async () => {
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={makeSession()} handleRef={handleRef} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      scm: makeScmService(['/repo/src/a.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    expect(screen.getByTestId('acp-context-popover')).toBeTruthy()
    act(() => handleRef.current.popoverHide())
    expect(screen.queryByTestId('acp-context-popover')).toBeNull()
    expect(ta.value).toBe('#')
  })

  it('does not also open the @-mention popover while # is active', async () => {
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(FILES),
      scm: makeScmService(['/repo/src/a.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    expect(screen.getByTestId('acp-context-popover')).toBeTruthy()
    expect(screen.queryByTestId('acp-mention-popover')).toBeNull()
  })

  it('does not also open the # popover while @ is active', async () => {
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(FILES),
      scm: makeScmService(['/repo/src/a.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await flush()
    expect(screen.getByTestId('acp-mention-popover')).toBeTruthy()
    expect(screen.queryByTestId('acp-context-popover')).toBeNull()
  })

  it('slash popover takes precedence over the # popover while composing a slash command', () => {
    renderWithServices(<PromptInput session={makeSession({ commands: COMMANDS })} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      scm: makeScmService(['/repo/src/a.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '/diff')
    expect(screen.getByTestId('acp-slash-popover')).toBeTruthy()
    expect(screen.queryByTestId('acp-context-popover')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// #commit picker flow — selecting the "Git Commit…" entry from the # popover
// hands off to an independent QuickPick (CommitRefPicker) driven by
// ICommandService/IQuickInputService rather than inserting synchronously.
// Provider/picker correctness is covered by contextSuggestions.test.ts and
// commitRefPicker.test.ts; here we only exercise the PromptInput wiring.
// ---------------------------------------------------------------------------

interface FakeQuickPick {
  placeholder: string | undefined
  matchOnDescription: boolean
  matchOnDetail: boolean
  busy: boolean
  items: readonly IQuickPickItem[]
  readonly onDidAccept: Event<IQuickPickItem[]>
  readonly onDidHide: Event<void>
  show(): void
  hide(): void
  dispose(): void
  accept(item: IQuickPickItem): void
}

function makeFakeCommandService(
  handlers: Record<string, (...args: unknown[]) => unknown>,
): ICommandServiceType {
  return {
    _serviceBrand: undefined,
    executeCommand: async (id: string, ...args: unknown[]) => handlers[id]?.(...args),
  } as unknown as ICommandServiceType
}

function makeFakeQuickInput(): {
  service: IQuickInputServiceType
  getPicker: () => FakeQuickPick | undefined
} {
  let current: FakeQuickPick | undefined
  const service = {
    _serviceBrand: undefined,
    createQuickPick: () => {
      const onDidAccept = new Emitter<IQuickPickItem[]>()
      const onDidHide = new Emitter<void>()
      const qp: FakeQuickPick = {
        placeholder: undefined,
        matchOnDescription: false,
        matchOnDetail: false,
        busy: false,
        items: [],
        onDidAccept: onDidAccept.event,
        onDidHide: onDidHide.event,
        show: () => {},
        hide: () => onDidHide.fire(),
        dispose: () => {
          onDidAccept.dispose()
          onDidHide.dispose()
        },
        accept: (item) => onDidAccept.fire([item]),
      }
      current = qp
      return qp
    },
  }
  return { service: service as unknown as IQuickInputServiceType, getPicker: () => current }
}

const COMMIT: GitGraphCommitDto = {
  hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  parents: [],
  author: 'Alice',
  email: 'alice@example.com',
  date: 1700000000,
  message: 'fix login bug',
  heads: [],
  tags: [],
  remotes: [],
  stash: null,
  worktrees: [],
}

describe('PromptInput — # commit picker flow', () => {
  async function flush(): Promise<void> {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }

  function commandsWithCommit(): ICommandServiceType {
    return makeFakeCommandService({
      [GitGraphCommands.setRepo]: () => undefined,
      [GitGraphCommands.getCommits]: () =>
        ({
          commits: [COMMIT],
          head: null,
          headName: null,
          moreAvailable: false,
          uncommittedChanges: 0,
          baseline: null,
        }) satisfies GitGraphLoadResult,
    })
  }

  it('selecting the Git Commit entry opens a QuickPick and inserts the picked commit as a pill', async () => {
    const session = makeSession()
    const { service: quickInput, getPicker } = makeFakeQuickInput()
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      scm: makeScmService([]),
      commands: commandsWithCommit(),
      quickInput,
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    const option = screen.getAllByRole('option').find((o) => o.textContent?.includes('Git Commit'))
    expect(option).toBeTruthy()

    fireEvent.mouseDown(option!)
    // The "#" token is removed and the popover closes immediately — the
    // QuickPick runs independently while the input stays clean.
    expect(ta.value).toBe('')
    expect(screen.queryByTestId('acp-context-popover')).toBeNull()

    await waitFor(() => expect(getPicker()?.items).toHaveLength(1))
    act(() => getPicker()!.accept(getPicker()!.items[0]!))
    // `pick()`'s `.then` inserts the pill outside act; drain it so the Enter
    // below reads the committed text (same hazard as openEntry in the
    // extension chat-context flow).
    await flush()
    await waitFor(() => expect(ta.value).toContain('#a1b2c3d fix login bug'))

    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledTimes(1)
    const [, refs] = session.sendPrompt.mock.calls[0]!
    expect(refs).toHaveLength(1)
    expect(refs[0].ref).toMatchObject({
      kind: 'commit',
      label: 'a1b2c3d fix login bug',
      uri: URI.file('/repo').toString(),
      meta: { commitHash: COMMIT.hash, description: COMMIT.message },
    })
  })

  it('dismissing the QuickPick leaves the input clean with no stray ref', async () => {
    const session = makeSession()
    const { service: quickInput, getPicker } = makeFakeQuickInput()
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      scm: makeScmService([]),
      commands: commandsWithCommit(),
      quickInput,
    })
    const ta = getTextarea()
    typeAt(ta, '#')
    await flush()
    const option = screen.getAllByRole('option').find((o) => o.textContent?.includes('Git Commit'))
    fireEvent.mouseDown(option!)
    expect(ta.value).toBe('')

    await waitFor(() => expect(getPicker()?.items).toHaveLength(1))
    act(() => getPicker()!.hide())

    fireEvent.change(ta, { target: { value: 'hello' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledWith('hello', [], [], [])
  })
})

// ---------------------------------------------------------------------------
// # extension chat-context flow — an extension-contributed entry is a trigger:
// accepting it asks the extension (through IChatContextService) to run its own
// picker, and only the returned item becomes a pill. Same two-step shape as the
// # commit flow above; provider correctness lives in contextSuggestions.test.ts
// and ChatContextService.test.ts.
// ---------------------------------------------------------------------------

describe('PromptInput — # extension chat-context flow', () => {
  async function flush(): Promise<void> {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }

  const PROVIDERS = [
    {
      handle: 3,
      provider: {
        label: 'Perforce Changelist…',
        description: 'Add a changelist',
        keywords: ['changelist', 'cl', 'p4'],
      },
    },
  ]
  const ITEM = {
    label: 'Perforce changelist 1234',
    text: 'Perforce changelist 1234: fix the parser',
  }

  async function openEntry(ta: HTMLTextAreaElement): Promise<void> {
    typeAt(ta, '#changelist')
    await flush()
    const option = screen
      .getAllByRole('option')
      .find((o) => o.textContent?.includes('Perforce Changelist'))
    expect(option).toBeTruthy()
    fireEvent.mouseDown(option!)
    // resolveItem's `.then` inserts the pill outside any act scope, while
    // `ta.value` mirrors the Monaco model synchronously — a `waitFor` on it can
    // resolve before React commits that edit, and the caller's Enter would then
    // read the stale render (empty `text` → submit bails out).
    await flush()
  }

  it('accepting an extension entry resolves it and inserts the returned item as a pill', async () => {
    const session = makeSession()
    const chatContext = makeChatContextService(PROVIDERS, ITEM)
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      chatContext,
    })
    const ta = getTextarea()
    await openEntry(ta)
    // The trigger token is consumed; the extension's picker runs out of band.
    expect(ta.value).not.toContain('#changelist')

    await waitFor(() => expect(ta.value).toContain('#Perforce changelist 1234'))
    // The workspace folder doubles as the session root, so it scopes the provider.
    expect(chatContext.resolveItem).toHaveBeenCalledWith(3, 'changelist', { sessionDir: '/repo' })

    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledTimes(1)
    const [, refs] = session.sendPrompt.mock.calls[0]!
    expect(refs).toHaveLength(1)
    expect(refs[0].ref).toMatchObject({
      kind: 'chatContext',
      label: ITEM.label,
      meta: { text: ITEM.text },
    })
  })

  it('a cancelled provider pick leaves the input clean with no stray ref', async () => {
    const session = makeSession()
    const chatContext = makeChatContextService(PROVIDERS, undefined)
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      chatContext,
    })
    const ta = getTextarea()
    await openEntry(ta)
    await waitFor(() => expect(chatContext.resolveItem).toHaveBeenCalled())
    await flush()

    expect(ta.value).toBe('')
    typeAt(ta, 'hello')
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledWith('hello', [], [], [])
  })

  it('scopes the provider to the session subdirectory, not the workspace root', async () => {
    const session = makeSession({ cwd: '/repo/sub' })
    const chatContext = makeChatContextService(PROVIDERS, ITEM)
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      chatContext,
    })
    await openEntry(getTextarea())

    await waitFor(() =>
      expect(chatContext.resolveItem).toHaveBeenCalledWith(3, 'changelist', {
        sessionDir: '/repo/sub',
      }),
    )
  })

  it('an unrelated query never surfaces an extension entry', async () => {
    const chatContext = makeChatContextService(PROVIDERS, ITEM)
    renderWithServices(<PromptInput session={makeSession()} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      chatContext,
    })
    typeAt(getTextarea(), '#zzz')
    await flush()
    expect(
      screen.queryAllByRole('option').filter((o) => o.textContent?.includes('Perforce Changelist')),
    ).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// File / folder picker triggers — `@@` opens a file picker, `@#` a folder
// picker (SimpleFileDialog). On pick the chosen resource is spliced in as an
// @-mention and recorded so it serializes to a resource_link on send.
// ---------------------------------------------------------------------------

describe('PromptInput — @@ / @# file picker triggers', () => {
  it('opens the file picker on @@ and inserts the pick as a recorded mention', async () => {
    nextPick = URI.file('/repo/src/main.ts')
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '@@', selectionStart: 2 } })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    // File picker was requested (files only, not folders).
    expect(showOpenDialogSpy).toHaveBeenCalledTimes(1)
    const opts = showOpenDialogSpy.mock.calls[0]![0]
    expect(opts.canSelectFiles).toBe(true)
    expect(opts.canSelectFolders).toBe(false)
    // The `@@` trigger is gone; the workspace-relative mention pill is inserted.
    expect(ta.value).toBe('@src/main.ts ')
    // Submitting hands the range-tracked ref to sendPrompt.
    fireEvent.keyDown(ta, { key: 'Enter' })
    const [, refs] = session.sendPrompt.mock.calls[0]!
    expect(refs).toHaveLength(1)
    expect(refs[0].ref).toMatchObject({
      kind: 'file',
      label: 'src/main.ts',
      uri: URI.file('/repo/src/main.ts').toString(),
    })
  })

  it('opens the folder picker on @# with folders selectable', async () => {
    nextPick = URI.file('/repo/levels')
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '@#', selectionStart: 2 } })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    const opts = showOpenDialogSpy.mock.calls[0]![0]
    expect(opts.canSelectFiles).toBe(false)
    expect(opts.canSelectFolders).toBe(true)
    expect(ta.value).toBe('@levels ')
  })

  it('strips the trigger and inserts nothing when the picker is cancelled', async () => {
    nextPick = undefined // cancelled
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'look @@', selectionStart: 7 } })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(showOpenDialogSpy).toHaveBeenCalledTimes(1)
    // Trigger removed, no mention added, surrounding text preserved.
    expect(ta.value).toBe('look ')
  })

  it('splices the mention at the trigger position, keeping surrounding text', async () => {
    nextPick = URI.file('/repo/a.ts')
    const session = makeSession()
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'see @@ please', selectionStart: 6 } })

    await waitFor(() => expect(ta.value).toBe('see @a.ts please'))
  })

  // A session rooted at a subdirectory starts the pickers there and labels the
  // pick from there. The label is not cosmetic: it lands in the prompt text as
  // `@<label>` and the agent resolves it against its own cwd (= session cwd),
  // so a workspace-relative label would point at a path that does not exist.

  it('starts the @@ picker at the session subdirectory and labels the pick from there', async () => {
    nextPick = URI.file('/repo/packages/app/src/main.ts')
    const session = makeSession({ cwd: '/repo/packages/app' })
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '@@', selectionStart: 2 } })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(showOpenDialogSpy.mock.calls[0]![0].defaultUri?.toString()).toBe(
      URI.file('/repo/packages/app').toString(),
    )
    expect(ta.value).toBe('@src/main.ts ')
    fireEvent.keyDown(ta, { key: 'Enter' })
    const [, refs] = session.sendPrompt.mock.calls[0]!
    expect(refs[0].ref).toMatchObject({
      kind: 'file',
      label: 'src/main.ts',
      uri: URI.file('/repo/packages/app/src/main.ts').toString(),
    })
  })

  it('starts the @# folder picker at the session subdirectory', async () => {
    nextPick = URI.file('/repo/packages/app/levels')
    const session = makeSession({ cwd: '/repo/packages/app' })
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '@#', selectionStart: 2 } })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(showOpenDialogSpy.mock.calls[0]![0].defaultUri?.toString()).toBe(
      URI.file('/repo/packages/app').toString(),
    )
    expect(ta.value).toBe('@levels ')
  })

  it('keeps the workspace root for a session rooted at the folder itself', async () => {
    nextPick = URI.file('/repo/src/main.ts')
    const session = makeSession({ cwd: '/repo' })
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '@@', selectionStart: 2 } })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(showOpenDialogSpy.mock.calls[0]![0].defaultUri?.toString()).toBe(
      URI.file('/repo').toString(),
    )
    expect(ta.value).toBe('@src/main.ts ')
  })

  it('falls back to the absolute path for a pick outside the session scope', async () => {
    nextPick = URI.file('/repo/root-only.ts')
    const session = makeSession({ cwd: '/repo/packages/app' })
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '@@', selectionStart: 2 } })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(ta.value).toBe(`@${URI.file('/repo/root-only.ts').fsPath} `)
  })

  it('omits defaultUri and mentions an absolute path without a workspace folder', async () => {
    nextPick = URI.file('/tmp/a.ts')
    renderWithServices(<PromptInput session={makeSession()} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: '@@', selectionStart: 2 } })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    const opts = showOpenDialogSpy.mock.calls[0]![0]
    // `defaultUri?: URI` under exactOptionalPropertyTypes: the key must be
    // absent, never present-with-undefined.
    expect('defaultUri' in opts).toBe(false)
    expect(ta.value).toBe(`@${URI.file('/tmp/a.ts').fsPath} `)
  })

  it('labels a dropped file relative to the session scope', async () => {
    const session = makeSession({ cwd: '/repo/packages/app' })
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    const uri = URI.file('/repo/packages/app/src/inside.ts').toString()
    fireEvent.drop(ta, {
      dataTransfer: {
        files: [],
        types: ['text/uri-list'],
        getData: (mime: string) => (mime === 'text/uri-list' ? uri : ''),
      },
    })
    await waitFor(() => expect(ta.value).toBe('@src/inside.ts '))
  })
})

// ---------------------------------------------------------------------------
// Ref inbox — Explorer / SCM "Send to Agent Chat" deposits PromptRefs keyed by
// the local session id; the input inserts them as tracked pills (same end state
// as a file drop). Cold-mount deposits must survive until Monaco is ready.
// ---------------------------------------------------------------------------

describe('PromptInput — ref inbox', () => {
  const fileRef = (relPath: string): ReturnType<typeof mentionEntryToRef> =>
    mentionEntryToRef({ uri: URI.file(`/repo/${relPath}`).toString(), relPath })

  it('inserts refs deposited before mount once the editor is ready', async () => {
    const session = makeSession({ id: 's1' })
    AcpPromptRefInbox.deposit('s1', [fileRef('src/a.ts')])
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    await waitFor(() => expect(getTextarea().value).toBe('@src/a.ts '))
  })

  it('inserts multiple mounted deposits in order and sends them as refs', async () => {
    const session = makeSession({ id: 's1' })
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    act(() => {
      AcpPromptRefInbox.deposit('s1', [fileRef('src/a.ts'), fileRef('src/b.ts')])
    })
    await waitFor(() => expect(ta.value).toBe('@src/a.ts @src/b.ts '))

    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledTimes(1)
    const [text, refs] = session.sendPrompt.mock.calls[0]!
    expect(text).toBe('@src/a.ts @src/b.ts ')
    expect((refs as readonly PlacedRef[]).map((placed) => placed.ref.kind)).toEqual([
      'file',
      'file',
    ])
  })

  it('preserves a folder ref kind through send', async () => {
    const session = makeSession({ id: 's1' })
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    const ta = getTextarea()
    act(() => {
      AcpPromptRefInbox.deposit('s1', [
        mentionEntryToRef({ uri: URI.file('/repo/src').toString(), relPath: 'src' }, 'folder'),
      ])
    })
    await waitFor(() => expect(ta.value).toBe('@src '))

    fireEvent.keyDown(ta, { key: 'Enter' })
    const [, refs] = session.sendPrompt.mock.calls[0]!
    expect(refs[0]?.ref.kind).toBe('folder')
  })

  it('only drains the refs deposited for its own session', async () => {
    const session = makeSession({ id: 's1' })
    renderWithServices(<PromptInput session={session} />, {
      workspace: makeWorkspaceService(URI.file('/repo')),
    })
    act(() => {
      AcpPromptRefInbox.deposit('s2', [fileRef('src/other.ts')])
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(getTextarea().value).toBe('')
  })
})

// ---------------------------------------------------------------------------
// Focus handoff — Ctrl+Alt+I command (via the AcpChatWidget handle) and the
// auto-focus on session swap. Both must land on the same textarea.
// ---------------------------------------------------------------------------

describe('PromptInput — focus handoff', () => {
  it('exposes focus() on the widget handle to focus the editor focus host', () => {
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={makeSession()} handleRef={handleRef} />)
    const host = getFocusHost()
    expect(document.activeElement).not.toBe(host)
    act(() => {
      handleRef.current.focus()
    })
    expect(document.activeElement).toBe(host)
  })

  it('focuses the editor focus host when the active session id changes', () => {
    const first = makeSession({ id: 's1' })
    const { rerender } = renderWithServices(<PromptInput session={first} />)
    const host = getFocusHost()
    // Initial mount must NOT auto-focus — we don't want to steal focus from
    // whatever click opened the panel.
    expect(document.activeElement).not.toBe(host)
    const second = makeSession({ id: 's2' })
    rerender(<PromptInput session={second} />)
    expect(document.activeElement).toBe(host)
  })

  it('does not refocus when the same session re-renders', () => {
    const session = makeSession()
    const { rerender } = renderWithServices(<PromptInput session={session} />)
    const host = getFocusHost()
    expect(document.activeElement).not.toBe(host)
    rerender(<PromptInput session={session} />)
    expect(document.activeElement).not.toBe(host)
  })

  // Regression: the prompt editor (editContext: true, no DOM-editable focus host)
  // must mirror focus onto `acpPromptInputFocused` — NOT `editorTextFocus` — so the
  // global keybinding handler still treats it as a text surface (Delete/Backspace
  // reserved) while commands gated on `editorTextFocus` (findWordAtCursor, …) stay
  // out of the prompt. See docs/development/commands-and-context-keys.md
  // (the "focus context keys" section) for the mirror-image bug.
  it('sets acpPromptInputFocused (not editorTextFocus) while the prompt editor holds focus, clears on blur', () => {
    const contextKeyService = new ContextKeyService()
    renderWithServices(<PromptInput session={makeSession()} />, { contextKeyService })
    const host = getFocusHost()

    expect(contextKeyService.get('acpPromptInputFocused')).not.toBe(true)
    act(() => host.focus())
    expect(contextKeyService.get('acpPromptInputFocused')).toBe(true)
    expect(contextKeyService.get('editorTextFocus')).not.toBe(true)
    act(() => host.blur())
    expect(contextKeyService.get('acpPromptInputFocused')).toBe(false)
  })

  // Regression: on a cold start Monaco loads lazily, and the prompt's mount can
  // complete while another field (e.g. a permission card's steer textarea) has
  // focus. Its auto-focus must not steal focus — and the keystrokes of an
  // in-flight fill — from that field.
  it('does not steal focus from another text input when a deferred Monaco load completes', async () => {
    const field = document.createElement('textarea')
    document.body.appendChild(field)
    try {
      field.focus()
      let finishLoad: (m: MonacoModule) => void = () => {}
      const pendingLoad = new Promise<MonacoModule>((resolve) => {
        finishLoad = resolve
      })
      vi.spyOn(MonacoLoader, 'peek').mockReturnValue(undefined)
      vi.spyOn(MonacoLoader, 'ensureInitialized').mockReturnValue(pendingLoad)

      renderWithServices(<PromptInput session={makeSession()} autoFocus />)
      expect(document.querySelector('.native-edit-context')).toBeNull()

      await act(async () => {
        finishLoad(monacoStub as unknown as MonacoModule)
        await pendingLoad
      })

      expect(document.querySelector('.native-edit-context')).not.toBeNull()
      expect(document.activeElement).toBe(field)
    } finally {
      field.remove()
    }
  })

  it('still auto-focuses after a deferred Monaco load when no other text input holds focus', async () => {
    let finishLoad: (m: MonacoModule) => void = () => {}
    const pendingLoad = new Promise<MonacoModule>((resolve) => {
      finishLoad = resolve
    })
    vi.spyOn(MonacoLoader, 'peek').mockReturnValue(undefined)
    vi.spyOn(MonacoLoader, 'ensureInitialized').mockReturnValue(pendingLoad)

    renderWithServices(<PromptInput session={makeSession()} autoFocus />)
    expect(document.querySelector('.native-edit-context')).toBeNull()

    await act(async () => {
      finishLoad(monacoStub as unknown as MonacoModule)
      await pendingLoad
    })

    expect(document.activeElement).toBe(getFocusHost())
  })
})

// ---------------------------------------------------------------------------
// Draft persistence — each session keeps its own unsent text via
// AcpPromptDraftCache. ChatBody keys PromptInput by session id, so switching
// sessions remounts the component; the draft is restored from the cache.
// ---------------------------------------------------------------------------

describe('PromptInput — draft persistence', () => {
  it('atomically replaces text and selection contexts from the rewind inbox', () => {
    const session = makeSession({ id: 's1' })
    const context: SelectionContext = {
      uri: 'file:///repo/src/a.ts',
      relPath: 'src/a.ts',
      text: 'const answer = 42',
      startLine: 7,
      endLine: 7,
      languageId: 'typescript',
    }
    renderWithServices(<PromptInput session={session} />)
    fireEvent.change(getTextarea(), { target: { value: 'stale draft' } })

    act(() => {
      AcpPromptReplaceInbox.deposit('s1', { text: 'review this', contexts: [context] })
    })

    expect(getTextarea().value).toBe('review this')
    expect(screen.getByText('src/a.ts:7')).toBeTruthy()
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledWith('review this', [], [context], [])
  })

  it('keeps each session draft isolated in the cache', () => {
    renderWithServices(<PromptInput session={makeSession({ id: 's1' })} />)
    fireEvent.change(getTextarea(), { target: { value: 'draft for one' } })
    expect(AcpPromptDraftCache.load('s1')?.text).toBe('draft for one')
    expect(AcpPromptDraftCache.load('s2')).toBeUndefined()
  })

  it('restores the draft when the same session remounts', () => {
    const session = makeSession({ id: 's1' })
    renderWithServices(<PromptInput session={session} />)
    fireEvent.change(getTextarea(), { target: { value: 'unfinished thought' } })
    cleanup() // simulate switching away (PromptInput unmounts)
    renderWithServices(<PromptInput session={session} />)
    expect(getTextarea().value).toBe('unfinished thought')
  })

  it('restores tracked refs so a remounted draft still sends its references', async () => {
    const session = makeSession({ id: 's1' })
    const opts = {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(['/repo/src/main.ts']),
    }
    const handleRef = makeHandleRef()
    renderWithServices(<PromptInput session={session} handleRef={handleRef} />, opts)
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    typeAt(ta, '@main')
    act(() => handleRef.current.popoverAccept()) // accept mention → tracked pill
    expect(ta.value).toContain('@src/main.ts')

    cleanup() // switch away: PromptInput unmounts, draft + ref cached
    renderWithServices(<PromptInput session={session} />, opts)
    const restored = getTextarea()
    expect(restored.value).toContain('@src/main.ts')
    fireEvent.keyDown(restored, { key: 'Enter' }) // submit the restored draft
    expect(session.sendPrompt).toHaveBeenCalledTimes(1)
    const [, refs] = session.sendPrompt.mock.calls[0]!
    expect(refs).toHaveLength(1)
    expect(refs[0].ref).toMatchObject({
      kind: 'file',
      label: 'src/main.ts',
      uri: URI.file('/repo/src/main.ts').toString(),
    })
  })

  it('applies a phone-authored draft without publishing it back as a local edit', () => {
    renderWithServices(<PromptInput session={makeSession({ id: 's1' })} />)
    const sources: string[] = []
    const subscription = AcpPromptDraftCache.onDidChange((event) => {
      sources.push(event.source)
    })

    act(() => {
      AcpPromptDraftCache.save('s1', { text: 'typed on the phone', caret: 5 }, { source: 'remote' })
    })

    subscription.dispose()
    expect(getTextarea().value).toBe('typed on the phone')
    expect(sources).toEqual(['remote'])
  })

  it('keeps the local caret when a phone draft replaces the text', () => {
    renderWithServices(<PromptInput session={makeSession({ id: 's1' })} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'abcdef' } })
    ta.setSelectionRange(2, 2)

    act(() => {
      AcpPromptDraftCache.save('s1', { text: 'abcdefgh', caret: 8 }, { source: 'remote' })
    })

    expect(ta.value).toBe('abcdefgh')
    expect(ta.selectionStart).toBe(2)
  })

  it('publishes a local clear instead of treating it as an echo', () => {
    renderWithServices(<PromptInput session={makeSession({ id: 's1' })} />)
    const sources: string[] = []
    const subscription = AcpPromptDraftCache.onDidChange((event) => {
      sources.push(event.source)
    })

    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'gone' } })
    fireEvent.change(ta, { target: { value: '' } })

    subscription.dispose()
    expect(AcpPromptDraftCache.load('s1')).toBeUndefined()
    expect(sources.at(-1)).toBe('local')
  })

  it('clears the input for a remote empty draft without echoing it as local', () => {
    renderWithServices(<PromptInput session={makeSession({ id: 's1' })} />)
    fireEvent.change(getTextarea(), { target: { value: 'local text' } })
    const sources: string[] = []
    const subscription = AcpPromptDraftCache.onDidChange((event) => {
      sources.push(event.source)
    })

    act(() => {
      AcpPromptDraftCache.clear('s1', { source: 'remote' })
    })

    subscription.dispose()
    expect(getTextarea().value).toBe('')
    expect(sources).toEqual(['remote'])
  })

  it('clears the draft after the prompt is sent', () => {
    const session = makeSession({ id: 's1' })
    renderWithServices(<PromptInput session={session} />)
    const ta = getTextarea()
    fireEvent.change(ta, { target: { value: 'send me' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(session.sendPrompt).toHaveBeenCalledWith('send me', [], [], [])
    expect(AcpPromptDraftCache.load('s1')).toBeUndefined()
  })

  describe('image attachments', () => {
    it('pasting an image attaches a chip when the agent supports images', async () => {
      const session = makeSession({ imageSupported: true })
      renderWithServices(<PromptInput session={session} />)
      const ta = getTextarea()
      pasteImage(ta, makeImageFile())
      // FileReader → base64 is async; the chip appears once the read settles.
      expect(await screen.findByTestId('acp-prompt-image-chips')).toBeTruthy()
      expect(notifySpy).not.toHaveBeenCalled()
    })

    it('sends attached images with the prompt', async () => {
      const session = makeSession({ imageSupported: true })
      renderWithServices(<PromptInput session={session} />)
      const ta = getTextarea()
      pasteImage(ta, makeImageFile())
      await screen.findByTestId('acp-prompt-image-chips')
      fireEvent.change(ta, { target: { value: 'look at this' } })
      fireEvent.keyDown(ta, { key: 'Enter' })
      const call = session.sendPrompt.mock.calls[0]
      expect(call).toBeDefined()
      const [text, mentions, contexts, images] = call!
      expect(text).toBe('look at this')
      expect(mentions).toEqual([])
      expect(contexts).toEqual([])
      expect(images).toHaveLength(1)
      expect(images[0].mimeType).toBe('image/png')
    })

    it('rejects the paste and warns when the agent does not support images', async () => {
      const session = makeSession({ imageSupported: false })
      renderWithServices(<PromptInput session={session} />)
      const ta = getTextarea()
      pasteImage(ta, makeImageFile())
      await waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1))
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
    })

    // Monaco's editContext:true host hides image bytes from the sync
    // ClipboardEvent (files/items come back empty), and navigator.clipboard is
    // blocked by an unset Electron permission — so the image is read from the
    // main process via IHostService. Regression guard for the migration bug.
    it('attaches a pasted image via the host clipboard when the sync event is empty', async () => {
      nextClipboardImage = {
        dataBase64: btoa('fake-png-bytes'),
        mimeType: 'image/png',
        byteSize: 64,
      }
      const session = makeSession({ imageSupported: true })
      renderWithServices(<PromptInput session={session} />)
      const ta = getTextarea()
      // Empty sync clipboard — mirrors the EditContext ClipboardEvent.
      fireEvent.paste(ta, { clipboardData: { items: [], files: [] } })
      expect(await screen.findByTestId('acp-prompt-image-chips')).toBeTruthy()
      expect(readClipboardImageSpy).toHaveBeenCalledTimes(1)
      expect(notifySpy).not.toHaveBeenCalled()
    })

    it('does not read the host clipboard when the agent lacks image support', async () => {
      const session = makeSession({ imageSupported: false })
      renderWithServices(<PromptInput session={session} />)
      const ta = getTextarea()
      fireEvent.paste(ta, { clipboardData: { items: [], files: [] } })
      expect(readClipboardImageSpy).not.toHaveBeenCalled()
    })

    it('dragging an in-app image (URI only, no File) attaches it', async () => {
      const session = makeSession({ imageSupported: true })
      renderWithServices(<PromptInput session={session} />)
      const ta = getTextarea()
      const uri = URI.file('/repo/assets/pic.png').toString()
      // A resource drop must be claimed (default prevented) so it never bubbles
      // to the editor group body, which would open the image as an editor.
      const notPrevented = fireEvent.drop(ta, {
        dataTransfer: {
          files: [],
          types: ['text/uri-list'],
          getData: (mime: string) => (mime === 'text/uri-list' ? uri : ''),
        },
      })
      expect(notPrevented).toBe(false)
      // The image is read via IFileService and attached as a chip.
      expect(await screen.findByTestId('acp-prompt-image-chips')).toBeTruthy()
    })

    // Images are React state, not text, so Monaco's undo cannot reach them.
    // The widget handle exposes a separate stack gated on the model's
    // alternative version (see promptImageUndo.ts).
    it('undoes and redoes a pasted image through the widget handle', async () => {
      const session = makeSession({ imageSupported: true })
      const handleRef = makeHandleRef()
      const states: Array<{ canUndo: boolean; canRedo: boolean }> = []
      renderWithServices(
        <PromptInput
          session={session}
          handleRef={handleRef}
          onImageUndoStateChange={(state) => states.push(state)}
        />,
      )
      pasteImage(getTextarea(), makeImageFile())
      await screen.findByTestId('acp-prompt-image-chips')
      await waitFor(() => expect(states.at(-1)).toEqual({ canUndo: true, canRedo: false }))

      let undone = false
      act(() => {
        undone = handleRef.current.undoPromptImage()
      })
      expect(undone).toBe(true)
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
      await waitFor(() => expect(states.at(-1)).toEqual({ canUndo: false, canRedo: true }))

      let redone = false
      act(() => {
        redone = handleRef.current.redoPromptImage()
      })
      expect(redone).toBe(true)
      expect(await screen.findByTestId('acp-prompt-image-chips')).toBeTruthy()
      expect(states.at(-1)).toEqual({ canUndo: true, canRedo: false })
    })

    it('a hand-removed image cannot be brought back with Ctrl+Z', async () => {
      const session = makeSession({ imageSupported: true })
      const handleRef = makeHandleRef()
      const states: Array<{ canUndo: boolean; canRedo: boolean }> = []
      renderWithServices(
        <PromptInput
          session={session}
          handleRef={handleRef}
          onImageUndoStateChange={(state) => states.push(state)}
        />,
      )
      pasteImage(getTextarea(), makeImageFile())
      await screen.findByTestId('acp-prompt-image-chips')

      fireEvent.click(screen.getByRole('button', { name: 'Remove image' }))
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
      await waitFor(() => expect(states.at(-1)).toEqual({ canUndo: false, canRedo: false }))

      let undone = false
      act(() => {
        undone = handleRef.current.undoPromptImage()
      })
      expect(undone).toBe(false)
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
    })

    it('a fresh text edit discards the image redo branch', async () => {
      const session = makeSession({ imageSupported: true })
      const handleRef = makeHandleRef()
      renderWithServices(<PromptInput session={session} handleRef={handleRef} />)
      pasteImage(getTextarea(), makeImageFile())
      await screen.findByTestId('acp-prompt-image-chips')

      let undone = false
      act(() => {
        undone = handleRef.current.undoPromptImage()
      })
      expect(undone).toBe(true)

      fireEvent.change(getTextarea(), { target: { value: 'typing again' } })
      let redone = false
      act(() => {
        redone = handleRef.current.redoPromptImage()
      })
      expect(redone).toBe(false)
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
    })

    it('a programmatic ref insertion re-gates the image history', async () => {
      const session = makeSession({ imageSupported: true })
      const handleRef = makeHandleRef()
      const states: Array<{ canUndo: boolean; canRedo: boolean }> = []
      renderWithServices(
        <PromptInput
          session={session}
          handleRef={handleRef}
          onImageUndoStateChange={(state) => states.push(state)}
        />,
        { workspace: makeWorkspaceService(URI.file('/repo')) },
      )
      pasteImage(getTextarea(), makeImageFile())
      await screen.findByTestId('acp-prompt-image-chips')
      await waitFor(() => expect(states.at(-1)).toEqual({ canUndo: true, canRedo: false }))

      fireEvent.drop(getTextarea(), {
        dataTransfer: {
          files: [],
          types: ['text/uri-list'],
          getData: (mime: string) =>
            mime === 'text/uri-list' ? URI.file('/repo/a.ts').toString() : '',
        },
      })
      await waitFor(() => expect(getTextarea().value).toBe('@a.ts '))

      // The insert pushed a new undo element: the image entry now sits behind
      // it, so Ctrl+Z must fall through to Monaco instead of claiming the key.
      await waitFor(() => expect(states.at(-1)).toEqual({ canUndo: false, canRedo: false }))
      let undone = false
      act(() => {
        undone = handleRef.current.undoPromptImage()
      })
      expect(undone).toBe(false)
      expect(screen.getByTestId('acp-prompt-image-chips')).toBeTruthy()
    })

    it('drops the image history when a programmatic rewrite clears the model history', async () => {
      const session = makeSession({ imageSupported: true, commands: COMMANDS })
      const handleRef = makeHandleRef()
      const states: Array<{ canUndo: boolean; canRedo: boolean }> = []
      renderWithServices(
        <PromptInput
          session={session}
          handleRef={handleRef}
          onImageUndoStateChange={(state) => states.push(state)}
        />,
      )
      pasteImage(getTextarea(), makeImageFile())
      await screen.findByTestId('acp-prompt-image-chips')

      // Accepting a slash command rewrites the buffer through setValue, which
      // clears Monaco's undo history outright — entries keyed to old versions
      // can never line up again, so the stack must be reset.
      const ta = getTextarea()
      fireEvent.change(ta, { target: { value: '/' } })
      act(() => handleRef.current.popoverAccept())
      expect(ta.value).toBe('/help ')
      await waitFor(() => expect(states.at(-1)).toEqual({ canUndo: false, canRedo: false }))

      let undone = false
      act(() => {
        undone = handleRef.current.undoPromptImage()
      })
      expect(undone).toBe(false)
    })

    it('compresses an over-5MB pasted image before attaching', async () => {
      const session = makeSession({ imageSupported: true })
      const compressed = sizedBlob(200 * 1024, 'image/webp')
      downscaleMock.mockImplementationOnce(async () => compressed)
      renderWithServices(<PromptInput session={session} />)
      const ta = getTextarea()
      const file = makeSizedImageFile('big.png', 'image/png', 8 * 1024 * 1024)
      pasteImage(ta, file)
      expect(await screen.findByTestId('acp-prompt-image-chips')).toBeTruthy()
      expect(notifySpy).not.toHaveBeenCalled()
      expect(downscaleMock).toHaveBeenCalledWith(file)

      fireEvent.change(ta, { target: { value: 'send' } })
      fireEvent.keyDown(ta, { key: 'Enter' })
      const images = session.sendPrompt.mock.calls[0]?.[3]
      expect(images).toHaveLength(1)
      expect(images?.[0]?.mimeType).toBe('image/webp')
      expect(images?.[0]?.byteSize).toBe(200 * 1024)
    })

    it('rejects an original over 50 MB without compressing it', async () => {
      const session = makeSession({ imageSupported: true })
      renderWithServices(<PromptInput session={session} />)
      pasteImage(
        getTextarea(),
        makeSizedImageFile('huge.png', 'image/png', MAX_IMAGE_ORIGINAL_BYTES + 1),
      )
      await waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1))
      expect(notifySpy.mock.calls[0]?.[0]).toMatchObject({
        message: expect.stringContaining('50 MB'),
      })
      expect(downscaleMock).not.toHaveBeenCalled()
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
    })

    it('rejects when the compressed image is still over the limit', async () => {
      const session = makeSession({ imageSupported: true })
      downscaleMock.mockImplementationOnce(async () => sizedBlob(6 * 1024 * 1024))
      renderWithServices(<PromptInput session={session} />)
      pasteImage(getTextarea(), makeSizedImageFile('big.png', 'image/png', 8 * 1024 * 1024))
      await waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1))
      expect(notifySpy.mock.calls[0]?.[0]).toMatchObject({
        message: expect.stringContaining('still exceeds 5 MB'),
      })
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
    })

    it('rejects a >5MB GIF because GIFs are not compressed', async () => {
      const session = makeSession({ imageSupported: true })
      renderWithServices(<PromptInput session={session} />)
      pasteImage(getTextarea(), makeSizedImageFile('anim.gif', 'image/gif', 8 * 1024 * 1024))
      await waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1))
      expect(notifySpy.mock.calls[0]?.[0]).toMatchObject({
        message: expect.stringContaining('GIFs are not compressed'),
      })
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
    })

    it('compresses an over-5MB dragged image URI', async () => {
      const session = makeSession({ imageSupported: true })
      const compressed = sizedBlob(300 * 1024, 'image/webp')
      stubFileBytes = new Uint8Array(6 * 1024 * 1024)
      downscaleMock.mockImplementationOnce(async () => compressed)
      renderWithServices(<PromptInput session={session} />)
      const uri = URI.file('/repo/assets/big.png').toString()
      fireEvent.drop(getTextarea(), {
        dataTransfer: {
          files: [],
          types: ['text/uri-list'],
          getData: (mime: string) => (mime === 'text/uri-list' ? uri : ''),
        },
      })
      expect(await screen.findByTestId('acp-prompt-image-chips')).toBeTruthy()
      expect(notifySpy).not.toHaveBeenCalled()
      expect(stubFileStatSpy).toHaveBeenCalledTimes(1)
      expect(stubFileReadSpy).toHaveBeenCalledTimes(1)
      expect(downscaleMock).toHaveBeenCalledTimes(1)
      expect(downscaleMock.mock.calls[0]?.[0]?.size).toBe(6 * 1024 * 1024)
    })

    it('rejects a >50MB dragged image URI before reading it', async () => {
      const session = makeSession({ imageSupported: true })
      stubFileReportedSize = MAX_IMAGE_ORIGINAL_BYTES + 1
      renderWithServices(<PromptInput session={session} />)
      const uri = URI.file('/repo/assets/huge.png').toString()
      fireEvent.drop(getTextarea(), {
        dataTransfer: {
          files: [],
          types: ['text/uri-list'],
          getData: (mime: string) => (mime === 'text/uri-list' ? uri : ''),
        },
      })
      await waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1))
      expect(notifySpy.mock.calls[0]?.[0]).toMatchObject({
        message: expect.stringContaining('50 MB'),
      })
      expect(stubFileStatSpy).toHaveBeenCalledTimes(1)
      expect(stubFileReadSpy).not.toHaveBeenCalled()
      expect(downscaleMock).not.toHaveBeenCalled()
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
    })

    it('compresses an over-5MB host clipboard image', async () => {
      const session = makeSession({ imageSupported: true })
      nextClipboardImage = {
        dataBase64: btoa('fake-png-bytes'),
        mimeType: 'image/png',
        byteSize: 8 * 1024 * 1024,
      }
      const compressed = sizedBlob(200 * 1024, 'image/webp')
      downscaleMock.mockImplementationOnce(async () => compressed)
      renderWithServices(<PromptInput session={session} />)
      fireEvent.paste(getTextarea(), { clipboardData: { items: [], files: [] } })
      expect(await screen.findByTestId('acp-prompt-image-chips')).toBeTruthy()
      expect(notifySpy).not.toHaveBeenCalled()
      expect(downscaleMock).toHaveBeenCalledTimes(1)
    })

    it('rejects a >50MB host clipboard image without compressing it', async () => {
      const session = makeSession({ imageSupported: true })
      nextClipboardImage = {
        dataBase64: btoa('fake-png-bytes'),
        mimeType: 'image/png',
        byteSize: MAX_IMAGE_ORIGINAL_BYTES + 1,
      }
      renderWithServices(<PromptInput session={session} />)
      fireEvent.paste(getTextarea(), { clipboardData: { items: [], files: [] } })
      await waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1))
      expect(notifySpy.mock.calls[0]?.[0]).toMatchObject({
        message: expect.stringContaining('50 MB'),
      })
      expect(downscaleMock).not.toHaveBeenCalled()
      expect(screen.queryByTestId('acp-prompt-image-chips')).toBeNull()
    })

    it('reports one warning for a mixed batch and still attaches accepted images', async () => {
      const session = makeSession({ imageSupported: true })
      const compressed = sizedBlob(200 * 1024, 'image/webp')
      downscaleMock.mockImplementation(async () => compressed)
      renderWithServices(<PromptInput session={session} />)
      const huge = makeSizedImageFile('huge.png', 'image/png', MAX_IMAGE_ORIGINAL_BYTES + 1)
      const ok = makeSizedImageFile('ok.png', 'image/png', 8 * 1024 * 1024)
      fireEvent.paste(getTextarea(), {
        clipboardData: {
          items: [
            { kind: 'file', type: huge.type, getAsFile: () => huge },
            { kind: 'file', type: ok.type, getAsFile: () => ok },
          ],
          files: [huge, ok],
        },
      })
      expect(await screen.findByTestId('acp-prompt-image-chip')).toBeTruthy()
      await waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1))
      expect(notifySpy.mock.calls[0]?.[0]).toMatchObject({
        message: expect.stringContaining('50 MB'),
      })
      expect(downscaleMock).toHaveBeenCalledTimes(1)
    })
  })
})

// ---------------------------------------------------------------------------
// Drop-highlight lifecycle — the blue `.dropActive` outline painted while a
// resource is dragged over the input must always clear once the gesture ends,
// even when the drop/leave lands on Monaco's inner DOM (editContext host) or
// outside the host, or when the drag is cancelled (Esc) with no final event
// on the host. The host is nested Monaco; a naive React onDrop/onDragLeave on
// the host alone leaves the box stuck. Regression for drag-and-drop-context.
// ---------------------------------------------------------------------------

describe('PromptInput — drop highlight lifecycle', () => {
  const dropHost = (): HTMLElement => screen.getByTestId('acp-prompt-drop-host')

  function dragOverHost(): void {
    fireEvent.dragEnter(dropHost(), {
      dataTransfer: { files: [], types: ['text/uri-list'], getData: () => '' },
    })
    fireEvent.dragOver(dropHost(), {
      dataTransfer: { files: [], types: ['text/uri-list'], getData: () => '' },
    })
  }

  // happy-dom drops `relatedTarget` from the fireEvent init dict, so build the
  // DragEvent via createEvent and pin relatedTarget on it before dispatch.
  function dragLeaveHost(relatedTarget: Node | null): void {
    const host = dropHost()
    const ev = createEvent.dragLeave(host)
    Object.defineProperty(ev, 'relatedTarget', { value: relatedTarget, configurable: true })
    act(() => {
      fireEvent(host, ev)
    })
  }

  it('shows the drop outline while a resource is dragged over the input', () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    expect(dropHost().className).not.toContain(styles['dropActive'] as string)
    dragOverHost()
    expect(dropHost().className).toContain(styles['dropActive'] as string)
  })

  it('clears the outline when the drop lands on Monaco inner DOM (not the host)', () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    dragOverHost()
    expect(dropHost().className).toContain(styles['dropActive'] as string)
    // Real drops land inside Monaco's editContext DOM; the event bubbles up to
    // the host, whose onDrop must clear the highlight.
    const inner = getTextarea()
    fireEvent.drop(inner, {
      dataTransfer: { files: [], types: ['text/uri-list'], getData: () => '' },
    })
    expect(dropHost().className).not.toContain(styles['dropActive'] as string)
  })

  it('clears the outline when the drag leaves the host to an outside element', () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    dragOverHost()
    expect(dropHost().className).toContain(styles['dropActive'] as string)
    // Pointer leaves the host entirely (relatedTarget is outside) → clear.
    dragLeaveHost(document.body)
    expect(dropHost().className).not.toContain(styles['dropActive'] as string)
  })

  it('keeps the outline when the pointer moves from the host onto its own Monaco child', () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    dragOverHost()
    expect(dropHost().className).toContain(styles['dropActive'] as string)
    // A dragleave whose relatedTarget is still inside the host (moving onto the
    // nested Monaco editor) must NOT clear — otherwise the box flickers.
    dragLeaveHost(getTextarea())
    expect(dropHost().className).toContain(styles['dropActive'] as string)
  })

  it('clears the outline when the drag is cancelled with no drop on the host (Esc)', () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    dragOverHost()
    expect(dropHost().className).toContain(styles['dropActive'] as string)
    // Esc-cancel / drop-elsewhere fires a window-level dragend but no host
    // drop/leave; the highlight must still reset.
    fireEvent.dragEnd(window)
    expect(dropHost().className).not.toContain(styles['dropActive'] as string)
  })
})

// ---------------------------------------------------------------------------
// Prompt-area context menu — right-click on an attachment image chip or an
// @/# ref pill opens MenuId.AcpPromptContext (Copy Image / Copy Reference)
// instead of the timeline's menu. The pill hit test runs through
// refAtClientPoint; the monaco stub's getTargetAtClientPoint is pinned per
// test via _setTargetAtClientPointForTests.
// ---------------------------------------------------------------------------

const setTargetAtClientPoint = (
  monacoStub as unknown as {
    _setTargetAtClientPointForTests(position: { lineNumber: number; column: number } | null): void
  }
)._setTargetAtClientPointForTests

class CapturePromptContextArgAction extends Action2 {
  static readonly ID = 'test.acpPromptContext.captureArg'
  constructor() {
    super({
      id: CapturePromptContextArgAction.ID,
      title: localize2('test.acpPromptContext.captureArg', 'Capture Session Arg'),
      menu: [{ id: MenuId.AcpPromptContext, group: 'z_test', order: 1 }],
    })
  }
  override run(): void {}
}

describe('PromptInput — context menu', () => {
  const disposables: IDisposable[] = []
  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    setTargetAtClientPoint(null)
  })

  function renderForMenu(
    session: FakeSession,
    handleRef: { current: WidgetHandle },
    opts: Parameters<typeof renderWithServices>[1] = {},
  ) {
    const command = vi.fn()
    const contextKeyService = new ContextKeyService()
    const widget = new AcpChatWidgetService(contextKeyService, stubEditorGroupsService)
    const setPromptContextTarget = vi.spyOn(widget, 'setPromptContextTarget')
    const result = renderWithServices(<PromptInput session={session} handleRef={handleRef} />, {
      ...opts,
      contextKeyService,
      widget,
      commands: makeFakeCommandService({
        [CapturePromptContextArgAction.ID]: (arg) => command(arg),
      }),
    })
    return { command, setPromptContextTarget, ...result }
  }

  it('right-clicking an image chip opens the prompt menu with Copy Image and the image target', async () => {
    disposables.push(registerAction2(CapturePromptContextArgAction))
    disposables.push(registerAction2(CopyAcpImageAction))
    const session = makeSession({ imageSupported: true })
    const { command, setPromptContextTarget } = renderForMenu(session, makeHandleRef())
    pasteImage(getTextarea(), makeImageFile())
    const chip = await screen.findByTestId('acp-prompt-image-chip')

    fireEvent.contextMenu(chip, { detail: 1 })

    expect(setPromptContextTarget).toHaveBeenCalledWith('image')
    // The Copy Image item gates on `acpPromptContextImage` — its presence
    // proves both the context-key flip and the AcpPromptContext menu wiring.
    expect(screen.getByText('Copy Image')).toBeTruthy()
    fireEvent.click(screen.getByText('Capture Session Arg'))
    expect(command).toHaveBeenCalledWith({
      sessionId: 's1',
      target: { kind: 'image', src: expect.stringContaining('data:image/png;base64,') },
    })
  })

  it('right-clicking a ref pill opens the menu with Copy Reference and the reference text', async () => {
    disposables.push(registerAction2(CapturePromptContextArgAction))
    disposables.push(registerAction2(CopyAcpReferenceAction))
    const session = makeSession({ id: 's1' })
    const handleRef = makeHandleRef()
    const { command, setPromptContextTarget } = renderForMenu(session, handleRef, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(['/repo/src/main.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    typeAt(ta, '@main')
    act(() => handleRef.current.popoverAccept()) // accept mention → tracked pill
    expect(ta.value).toContain('@src/main.ts')

    // The pill spans offsets [0, 12); pin the hit test at offset 1 (column 2).
    setTargetAtClientPoint({ lineNumber: 1, column: 2 })
    fireEvent.contextMenu(ta, { detail: 1 })

    expect(setPromptContextTarget).toHaveBeenCalledWith('ref')
    expect(screen.getByText('Copy Reference')).toBeTruthy()
    fireEvent.click(screen.getByText('Capture Session Arg'))
    expect(command).toHaveBeenCalledWith({
      sessionId: 's1',
      target: { kind: 'text', text: URI.file('/repo/src/main.ts').fsPath },
    })
  })

  it('right-clicking a selection-context chip opens the menu with Copy Text and the chip text', async () => {
    disposables.push(registerAction2(CapturePromptContextArgAction))
    disposables.push(registerAction2(CopyAcpContextTextAction))
    const session = makeSession({ id: 's1' })
    const context: SelectionContext = {
      uri: 'file:///repo/src/a.ts',
      relPath: 'src/a.ts',
      text: 'const answer = 42',
      startLine: 7,
      endLine: 7,
      languageId: 'typescript',
    }
    // Seed the draft cache so the chips render from the initial mount.
    AcpPromptDraftCache.save('s1', { text: '', contexts: [context] })
    const { command, setPromptContextTarget } = renderForMenu(session, makeHandleRef())
    const chip = await screen.findByTestId('acp-selection-context-chip')

    fireEvent.contextMenu(chip, { detail: 1 })

    expect(setPromptContextTarget).toHaveBeenCalledWith('text')
    // The Copy Text item gates on `acpPromptContextChipText`.
    expect(screen.getByText('Copy Text')).toBeTruthy()
    fireEvent.click(screen.getByText('Capture Session Arg'))
    expect(command).toHaveBeenCalledWith({
      sessionId: 's1',
      target: { kind: 'text', text: 'const answer = 42' },
    })
  })

  it('leaves right-click outside any pill untouched (no menu, default not prevented)', async () => {
    disposables.push(registerAction2(CapturePromptContextArgAction))
    const session = makeSession({ id: 's1' })
    const handleRef = makeHandleRef()
    const { setPromptContextTarget } = renderForMenu(session, handleRef, {
      workspace: makeWorkspaceService(URI.file('/repo')),
      fileSearch: makeFileSearch(['/repo/src/main.ts']),
    })
    const ta = getTextarea()
    typeAt(ta, '@')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    typeAt(ta, '@main')
    act(() => handleRef.current.popoverAccept())

    // Past the pill (end-exclusive offset 12) and its trailing space.
    setTargetAtClientPoint({ lineNumber: 1, column: 14 })
    const notPrevented = fireEvent.contextMenu(ta, { detail: 1 })
    expect(notPrevented).toBe(true)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(setPromptContextTarget).not.toHaveBeenCalled()
  })

  it('does not open the menu when the hit test returns no position', () => {
    disposables.push(registerAction2(CapturePromptContextArgAction))
    const session = makeSession({ id: 's1' })
    const { setPromptContextTarget } = renderForMenu(session, makeHandleRef())
    setTargetAtClientPoint(null)
    fireEvent.contextMenu(getTextarea(), { detail: 1 })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(setPromptContextTarget).not.toHaveBeenCalled()
  })
})

describe('PromptInput — timeline display picker', () => {
  it('opens the five-option list, marks the current mode and commits a pick', () => {
    const session = makeSession()
    const setMode = vi.spyOn(session, 'setCollapseMode')
    renderWithServices(<PromptInput session={session} />)
    const trigger = screen.getByTestId('acp-collapse-mode-trigger')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const popover = screen.getByTestId('acp-collapse-mode-popover')
    const options = [...popover.querySelectorAll('[role="option"]')]
    expect(options).toHaveLength(5)
    expect(options[0]?.getAttribute('data-current')).toBe('true')
    expect(options[3]?.textContent).toBe('Hide thinking')
    expect(options[4]?.textContent).toBe('Only Message')

    fireEvent.mouseDown(options[3]!)
    expect(setMode).toHaveBeenCalledWith('hideThinking')
    expect(screen.queryByTestId('acp-collapse-mode-popover')).toBeNull()
  })

  it('closes without writing when the current mode is picked again', () => {
    const session = makeSession()
    const setMode = vi.spyOn(session, 'setCollapseMode')
    renderWithServices(<PromptInput session={session} />)
    fireEvent.click(screen.getByTestId('acp-collapse-mode-trigger'))
    const options = screen
      .getByTestId('acp-collapse-mode-popover')
      .querySelectorAll('[role="option"]')

    fireEvent.mouseDown(options[0]!)
    expect(setMode).not.toHaveBeenCalled()
    expect(screen.queryByTestId('acp-collapse-mode-popover')).toBeNull()
  })

  it('Escape closes the list and hands focus back to the trigger', async () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    const trigger = screen.getByTestId('acp-collapse-mode-trigger')
    fireEvent.click(trigger)
    expect(screen.getByTestId('acp-collapse-mode-popover')).toBeTruthy()
    // The surface wires Escape on the next animation frame; flush it.
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('acp-collapse-mode-popover')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('reopens with the cursor on the active mode rather than the last hovered row', async () => {
    renderWithServices(<PromptInput session={makeSession()} />)
    const trigger = screen.getByTestId('acp-collapse-mode-trigger')
    fireEvent.click(trigger)
    const listbox = screen
      .getByTestId('acp-collapse-mode-popover')
      .querySelector('[role="listbox"]')
    expect(listbox).not.toBeNull()
    fireEvent.keyDown(listbox!, { key: 'ArrowDown' })
    fireEvent.keyDown(listbox!, { key: 'ArrowDown' })
    const moved = screen
      .getByTestId('acp-collapse-mode-popover')
      .querySelectorAll('[role="option"]')
    expect(moved[2]?.getAttribute('aria-selected')).toBe('true')

    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('acp-collapse-mode-popover')).toBeNull()

    fireEvent.click(trigger)
    const reopened = screen
      .getByTestId('acp-collapse-mode-popover')
      .querySelectorAll('[role="option"]')
    expect(reopened[0]?.getAttribute('aria-selected')).toBe('true')
  })
})
