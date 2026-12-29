/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for FileQuickAccessProvider: warms the full file listing once when the
 *  picker opens (reusing the @-mention cache) then filters it in-memory on every
 *  keystroke, the exact-path fast path, the 512 result cap, token cancellation,
 *  open editors (all types) mixed into the empty-query list and fuzzy matching,
 *  and the no-workspace fallback to the recent files list. Large listings get
 *  their own block: chunked off-keystroke scanning and match-set narrowing.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EditorInput,
  EditorRegistry,
  Emitter,
  IEditorGroupsService,
  IEditorResolverService,
  IFileSearchService,
  IFileService,
  IInstantiationService,
  ILayoutService,
  ILoggerService,
  IViewDescriptorService,
  IWorkspaceService,
  InstantiationService,
  NullLogger,
  ServiceCollection,
  URI,
  UriIdentityService,
  IUriIdentityService,
  ViewContainerLocation,
  type CancellationToken,
  type HostPlatform,
  type IEditorGroup,
  type IEditorResolverService as IEditorResolverServiceType,
  type IDisposable,
  type IEditorGroupsService as IEditorGroupsServiceType,
  type IFileSearchComplete,
  type IFileSearchService as IFileSearchServiceType,
  type IFileService as IFileServiceType,
  type IKeyMods,
  type IQuickInputButton,
  type IQuickPickItemButtonEvent,
  type IQuickPick,
  type IQuickPickItem,
  type IViewDescriptor,
  type IWorkspace,
  type IWorkspaceService as IWorkspaceServiceType,
  type QuickPickInput,
  type QuickPickPresentation,
} from '@universe-editor/platform'
import {
  FileQuickAccessProvider,
  SEARCH_DEBOUNCE_MS,
} from '../providers/FileQuickAccessProvider.js'
import { IExcludeService } from '../../exclude/ExcludeService.js'
import { FakeExcludeService } from '../../exclude/testing/fakeExcludeService.js'
import { IFocusScopeService } from '../../focus/FocusScopeService.js'
import { FakeFocusScopeService } from '../../focus/testing/fakeFocusScopeService.js'
import { IRecentFilesService, type IRecentFile } from '../../recentFiles/recentFilesService.js'
import { IRecentTargetsService, type RecentTarget } from '../../editor/RecentTargetsService.js'
import { IClosedEditorsService, type ClosedEditorEntry } from '../../editor/ClosedEditorsService.js'
import { invalidateMentionFileCache } from '../../acp/mentionFileSearch.js'
import { resourceIconId } from '../quickPickResourceIcon.js'
import { IWindowFocusService } from '../../windows/windowFocusService.js'
import { FakeWindowFocusService } from '../../windows/testing/fakeWindowFocusService.js'
import {
  IAuxiliaryEditorWindowService,
  type IAuxiliaryEditorWindowService as IAuxiliaryEditorWindowServiceType,
  type OpenEditorInNewWindowOptions,
  type OpenEditorInNewWindowResult,
} from '../../windows/auxiliaryEditorWindowService.js'

class FakeQuickPick<T extends IQuickPickItem> implements IQuickPick<T> {
  private readonly _onDidAccept = new Emitter<T[]>()
  private readonly _onDidHide = new Emitter<void>()
  private readonly _onDidChangeValue = new Emitter<string>()
  private readonly _onDidChangeActive = new Emitter<T | undefined>()
  readonly onDidAccept = this._onDidAccept.event
  readonly onDidHide = this._onDidHide.event
  readonly onDidChangeValue = this._onDidChangeValue.event
  readonly onDidChangeActive = this._onDidChangeActive.event

  private readonly _onDidTriggerButton = new Emitter<IQuickInputButton>()
  private readonly _onDidTriggerItemButton = new Emitter<IQuickPickItemButtonEvent<T>>()
  private readonly _onDidTriggerOk = new Emitter<IKeyMods>()
  readonly onDidTriggerButton = this._onDidTriggerButton.event
  readonly onDidTriggerItemButton = this._onDidTriggerItemButton.event
  readonly onDidTriggerOk = this._onDidTriggerOk.event
  valueSelection: [number, number] | undefined
  activeItems: readonly T[] = []
  selectedItems: readonly T[] = []
  canSelectMany = false
  readonly onDidChangeSelection = new Emitter<T[]>().event
  title: string | undefined
  buttons: readonly IQuickInputButton[] = []
  okLabel: string | undefined
  keepOpenOnAccept = false
  keyMods = { ctrl: false, alt: false }
  placeholder: string | undefined
  items: readonly QuickPickInput<T>[] = []
  prefix = ''
  mruIds: readonly string[] = []
  filterExternally = false
  itemNavigation = false
  filterMode: 'fuzzy' | 'word' = 'fuzzy'
  matchOnDescription = false
  matchOnDetail = false
  presentation: QuickPickPresentation = 'default'
  busy = false
  private _value = ''

  get value(): string {
    return this._value
  }

  set value(value: string) {
    this._value = value
  }

  fireValue(value: string): void {
    this._value = value
    this._onDidChangeValue.fire(value)
  }

  fireAccept(items: T[]): void {
    this._onDidAccept.fire(items)
  }

  show(): void {}
  hide(): void {
    this._onDidHide.fire()
  }
  dispose(): void {
    this._onDidAccept.dispose()
    this._onDidHide.dispose()
    this._onDidChangeValue.dispose()
    this._onDidChangeActive.dispose()
    this._onDidTriggerButton.dispose()
    this._onDidTriggerItemButton.dispose()
    this._onDidTriggerOk.dispose()
  }
}

class FakeWorkspaceService implements IWorkspaceServiceType {
  declare readonly _serviceBrand: undefined
  readonly onDidChangeWorkspace = new Emitter<IWorkspace | null>().event
  readonly onDidChangeRecent = new Emitter<readonly never[]>().event
  current: IWorkspace | null
  readonly recent = [] as never[]
  readonly whenReady: Promise<void> = Promise.resolve()
  constructor(root: URI | null) {
    this.current = root ? { folder: root, name: 'ws' } : null
  }
  async openFolder() {}
  async closeFolder() {}
  async clearRecent() {}
  async removeRecent() {}
}

interface FakeFileSearch extends IFileSearchServiceType {
  readonly calls: Array<{
    pattern: string
    matchAll: boolean | undefined
    excludes: readonly string[]
    ignore: readonly string[]
    maxResults: number | undefined
  }>
  resultPaths: string[]
  deferred: boolean
  /** 模拟主进程预热 walk 截断：matchAll 调用最多返回这么多条并置 limitHit。
   *  打分搜索（带 pattern 的兜底）是全树 top-K，不受此截断。 */
  truncateAt: number | undefined
  resolveAll(): void
}

/** 主进程清单里的路径形态：相对 root、`/` 分隔。 */
function relativePathFor(fsPath: string, rootPath: string): string {
  const norm = fsPath.replace(/\\/g, '/')
  return norm.startsWith(rootPath + '/') ? norm.slice(rootPath.length + 1) : norm
}

function makeFileSearch(root: URI): FakeFileSearch {
  const calls: FakeFileSearch['calls'] = []
  const resolvers: Array<() => void> = []
  const rootPath = root.fsPath.replace(/\\/g, '/').replace(/\/$/, '')
  const svc: FakeFileSearch = {
    _serviceBrand: undefined,
    calls,
    resultPaths: [],
    deferred: false,
    truncateAt: undefined,
    resolveAll() {
      while (resolvers.length > 0) resolvers.pop()?.()
    },
    async search(query): Promise<IFileSearchComplete> {
      calls.push({
        pattern: query.pattern,
        matchAll: query.matchAll,
        excludes: query.excludes ?? [],
        ignore: query.ignore ?? [],
        maxResults: query.maxResults,
      })
      const max = Math.min(
        query.maxResults ?? Number.MAX_SAFE_INTEGER,
        (query.matchAll ? svc.truncateAt : undefined) ?? Number.MAX_SAFE_INTEGER,
      )
      const pattern = query.pattern.trim().toLowerCase()
      const build = (): IFileSearchComplete => {
        const all = svc.resultPaths
          .map((p) => URI.file(p))
          .filter((uri) => {
            if (query.matchAll || pattern.length === 0) return true
            return uri.fsPath.replace(/\\/g, '/').toLowerCase().includes(pattern)
          })
        const limited = all.slice(0, max)
        // 主进程对 matchAll 的契约：只回相对路径；且调用方要求丢弃截断子集时
        // （omitTruncatedListing）整份为空 —— renderer 不持有残缺清单。
        if (query.matchAll) {
          const truncated = all.length > limited.length
          return {
            relPaths:
              truncated && query.omitTruncatedListing === true
                ? []
                : limited.map((uri) => relativePathFor(uri.fsPath, rootPath)),
            limitHit: truncated,
            filesWalked: all.length,
            directoriesWalked: 1,
            durationMs: 1,
          }
        }
        return {
          results: limited.map((uri, i) => {
            const relativePath = relativePathFor(uri.fsPath, rootPath)
            return {
              resource: uri,
              fsPath: uri.fsPath,
              relativePath,
              basename: relativePath.split('/').at(-1) ?? relativePath,
              score: 1000 - i,
            }
          }),
          limitHit: all.length > limited.length,
          filesWalked: all.length,
          directoriesWalked: 1,
          durationMs: 1,
        }
      }
      if (!svc.deferred) return build()
      return new Promise<IFileSearchComplete>((resolve) => resolvers.push(() => resolve(build())))
    },
  }
  return svc
}

class FakeRecentFilesService implements IRecentFilesService {
  declare readonly _serviceBrand: undefined
  private _resolve: (() => void) | undefined
  constructor(
    private readonly _items: readonly IRecentFile[] = [],
    private readonly _deferred = false,
  ) {}
  add(): void {}
  getAll(): Promise<readonly IRecentFile[]> {
    if (!this._deferred) return Promise.resolve(this._items)
    return new Promise((resolve) => {
      this._resolve = () => resolve(this._items)
    })
  }
  resolveAll(): void {
    this._resolve?.()
    this._resolve = undefined
  }
  clear(): void {}
}

/** Minimal IFileService: only exists() is exercised (exact-path fast path). */
function makeFileService(existing: Iterable<string> = []): IFileServiceType {
  const set = new Set([...existing].map((p) => URI.file(p).toString()))
  return {
    async exists(uri: URI): Promise<boolean> {
      return set.has(uri.toString())
    },
  } as unknown as IFileServiceType
}

function makeGroups(openEditors: EditorInput[] = [], sideEditors: EditorInput[] = []) {
  const activatedGroupIds: number[] = []
  const setActiveLog: EditorInput[] = []
  const openLog: Array<{ groupId: number; editor: EditorInput; options: unknown }> = []
  let nextId = 1
  const makeGroup = (editors: EditorInput[]) => {
    const id = nextId++
    return {
      id,
      editors,
      openEditor(editor: EditorInput, options?: unknown) {
        openLog.push({ groupId: id, editor, options })
      },
      contains(editor: EditorInput) {
        return editors.includes(editor)
      },
      setActive(editor: EditorInput) {
        setActiveLog.push(editor)
      },
    }
  }
  const group = makeGroup(openEditors)
  const all = sideEditors.length > 0 ? [group, makeGroup(sideEditors)] : [group]
  let active = group
  const groups = {
    get activeGroup() {
      return active
    },
    get openTargetGroup() {
      return active
    },
    get groups() {
      return all
    },
    activateGroup(g: { id: number }) {
      activatedGroupIds.push(g.id)
      const found = all.find((x) => x.id === g.id)
      if (found) active = found
    },
    getGroup(id: number) {
      return all.find((x) => x.id === id)
    },
    findGroup(_scope: unknown, source?: { id: number }, wrap?: boolean) {
      const idx = all.indexOf((source ?? active) as never)
      const next = all[idx + 1]
      if (next) return next
      return wrap ? all[0] : undefined
    },
    addGroup() {
      const g = makeGroup([])
      all.push(g)
      return g
    },
    moveEditor(editor: EditorInput, target: { id: number }, source: { id: number }) {
      const from = all.find((g) => g.id === source.id)
      const to = all.find((g) => g.id === target.id)
      if (!from || !to) return false
      const index = from.editors.indexOf(editor)
      if (index !== -1) from.editors.splice(index, 1)
      to.editors.push(editor)
      return true
    },
  } as unknown as IEditorGroupsServiceType
  return { groups, group, activatedGroupIds, setActiveLog, openLog, all }
}

class FakeEditorInput extends EditorInput {
  constructor(
    private readonly _typeId: string,
    private readonly _resource: URI | undefined,
    private readonly _name: string,
  ) {
    super()
  }
  override get typeId(): string {
    return this._typeId
  }
  override get resource(): URI | undefined {
    return this._resource
  }
  override getName(): string {
    return this._name
  }
  /** Present so `canCloneEditorInputForSplit` can be steered by registering a
   *  `deserialize` provider for this type in new-window copy tests. */
  serialize(): unknown {
    return this._resource ? { resource: this._resource.toString() } : undefined
  }
}

class FakeRecentTargetsService implements IRecentTargetsService {
  declare readonly _serviceBrand: undefined
  constructor(
    private readonly _items: readonly { editor: EditorInput; group: IEditorGroup }[],
    private readonly _views: readonly IViewDescriptor[] = [],
    private readonly _order: readonly RecentTarget[] = [],
  ) {}
  getRecentTargets(): readonly RecentTarget[] {
    if (this._order.length > 0) return this._order
    return this._items.map((i) => ({ kind: 'editor' as const, ...i }))
  }
  getRecentViews() {
    return this._views
  }
  rebaseAfterRestore(): void {}
}

/** Takes entries from a fixed list: the newest resource match is removed and
 *  returned, mirroring ClosedEditorsService.takeMostRecentMatching. */
class FakeClosedEditorsService implements IClosedEditorsService {
  declare readonly _serviceBrand: undefined
  readonly takeCalls: URI[] = []
  constructor(readonly entries: ClosedEditorEntry[] = []) {}
  popMostRecent(): ClosedEditorEntry | undefined {
    return undefined
  }
  getClosedEditors(): readonly ClosedEditorEntry[] {
    return [...this.entries].reverse()
  }
  takeMostRecentMatching(resource: URI): ClosedEditorEntry | undefined {
    this.takeCalls.push(resource)
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]!
      if (entry.resource.toString() === resource.toString()) {
        this.entries.splice(i, 1)
        return entry
      }
    }
    return undefined
  }
}

/** Records openEditor calls so tests can assert the picker routes through the
 *  resolver (which picks custom editors for e.g. PDFs) rather than hard-coding a
 *  text editor. */
class FakeEditorResolverService implements IEditorResolverServiceType {
  declare readonly _serviceBrand: undefined
  readonly opened: Array<{ uri: URI; pinned: boolean | undefined }> = []
  readonly created: URI[] = []
  registerEditor(): IDisposable {
    return { dispose() {} }
  }
  resolveEditors() {
    return []
  }
  createEditorInput(uri: URI): EditorInput {
    this.created.push(uri)
    return new FakeEditorInput('file', uri, uri.path)
  }
  async openEditor(uri: URI, options?: { preferredTypeId?: string; pinned?: boolean }) {
    this.opened.push({ uri, pinned: options?.pinned })
    this.created.push(uri)
  }
}

class FakeAuxiliaryEditorWindowService {
  declare readonly _serviceBrand: undefined
  readonly openCalls: Array<{
    editor: EditorInput
    options: OpenEditorInNewWindowOptions | undefined
  }> = []
  /** When false, openEditorInNewWindow resolves `{ok:false}` so fallbacks run. */
  succeed = true
  async openEditorInNewWindow(
    editor: EditorInput,
    options?: OpenEditorInNewWindowOptions,
  ): Promise<OpenEditorInNewWindowResult> {
    this.openCalls.push({ editor, options })
    if (this.succeed) {
      return { ok: true, window: undefined as never, editor }
    }
    return { ok: false, reason: 'error' }
  }
}

/** Records focusView calls so tests can assert a view pick switches to the view
 *  rather than trying to open it as a resource. */
class FakeLayoutService {
  readonly focusedViews: string[] = []
  async focusView(viewId: string): Promise<boolean> {
    this.focusedViews.push(viewId)
    return true
  }
}

const PANEL_CONTAINER = {
  id: 'workbench.view.terminal',
  label: 'Terminal',
  icon: 'terminal',
  order: 1,
  location: ViewContainerLocation.Panel,
} as const

function makeViewDescriptors(): IViewDescriptorService {
  return {
    getViewContainerByViewId: () => PANEL_CONTAINER,
  } as unknown as IViewDescriptorService
}

function makeView(id: string, name: string): IViewDescriptor {
  return { id, name, containerId: PANEL_CONTAINER.id, componentKey: id, order: 1 }
}

/** 只推进一轮宏任务：够等一条 await 链落地，但清单条目是分片构建的（超时预算就让出
 *  主线程，见 `buildMentionEntries`），慢机器上会跨片落地——凡是要断言"清单已生效"
 *  的地方必须用 `vi.waitFor` 轮询，不能假定 flush 一轮就绪。 */
function flushPromises(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** `vi.waitFor` 的轮询窗口：要跨过 200ms 的防抖闸门，给第一条轮询留出闸门之外的
 *  余量，否则它会赶在闸门触发前执行、把「尚未发布」误判为失败。 */
const WAIT_OPTS = { timeout: 2_000, interval: 20 } as const

function setup(
  opts: {
    root?: URI | null
    recent?: readonly IRecentFile[]
    /** Keep `getAll()` pending until `resolveAll()` to exercise late-arriving history. */
    recentDeferred?: boolean
    exclude?: IExcludeService
    focus?: IFocusScopeService
    existingFiles?: Iterable<string>
    openEditors?: EditorInput[]
    sideEditors?: EditorInput[]
    closedEntries?: ClosedEditorEntry[]
    views?: readonly IViewDescriptor[]
    /** Full interleaved MRU order overriding the default editors-first order. */
    recentTargetsOrder?: readonly RecentTarget[]
    /** Host platform the injected IUriIdentityService is bound to. Windows
     *  drive-letter case only folds on a case-insensitive host, so the
     *  drive-case scenarios below must bind 'win32'. */
    platform?: HostPlatform
  } = {},
) {
  const root = opts.root === undefined ? URI.file('/ws') : opts.root
  const workspace = new FakeWorkspaceService(root)
  const fileSearch = makeFileSearch(root ?? URI.file('/ws'))
  const recent = new FakeRecentFilesService(opts.recent ?? [], opts.recentDeferred ?? false)
  const groupsFake = makeGroups(opts.openEditors ?? [], opts.sideEditors ?? [])
  const closedEditors = new FakeClosedEditorsService([...(opts.closedEntries ?? [])])
  const recentTargets = new FakeRecentTargetsService(
    [
      ...(opts.openEditors ?? []).map((editor) => ({
        editor,
        group: groupsFake.all[0] as unknown as IEditorGroup,
      })),
      ...(opts.sideEditors ?? []).map((editor) => ({
        editor,
        group: groupsFake.all[1] as unknown as IEditorGroup,
      })),
    ],
    opts.views ?? [],
  )
  const layout = new FakeLayoutService()
  const services = new ServiceCollection()
  services.set(IWorkspaceService, workspace)
  services.set(IFileSearchService, fileSearch)
  services.set(IEditorGroupsService, groupsFake.groups)
  services.set(IRecentFilesService, recent)
  services.set(
    IRecentTargetsService,
    opts.recentTargetsOrder
      ? new FakeRecentTargetsService([], opts.views ?? [], opts.recentTargetsOrder)
      : recentTargets,
  )
  services.set(IClosedEditorsService, closedEditors)
  services.set(IViewDescriptorService, makeViewDescriptors())
  services.set(ILayoutService, layout as unknown as ILayoutService)
  services.set(IExcludeService, opts.exclude ?? new FakeExcludeService())
  services.set(IFocusScopeService, opts.focus ?? new FakeFocusScopeService())
  services.set(IUriIdentityService, new UriIdentityService(opts.platform ?? 'linux'))
  services.set(ILoggerService, { createLogger: () => new NullLogger() } as never)
  services.set(IFileService, makeFileService(opts.existingFiles))
  const windowFocus = new FakeWindowFocusService()
  services.set(IWindowFocusService, windowFocus)
  const resolver = new FakeEditorResolverService()
  services.set(IEditorResolverService, resolver)
  const auxWindows = new FakeAuxiliaryEditorWindowService()
  services.set(
    IAuxiliaryEditorWindowService,
    auxWindows as unknown as IAuxiliaryEditorWindowServiceType,
  )
  const inst = new InstantiationService(services)
  services.set(IInstantiationService, inst as unknown as IInstantiationService)
  const provider = inst.createInstance(FileQuickAccessProvider)
  return {
    provider,
    fileSearch,
    workspace,
    recent,
    resolver,
    groupsFake,
    closedEditors,
    layout,
    windowFocus,
    auxWindows,
  }
}

/** Selectable rows only: the filtered list interleaves section separators. */
function pickItems(picker: FakeQuickPick<IQuickPickItem>): IQuickPickItem[] {
  return picker.items.filter((item): item is IQuickPickItem => !('type' in item))
}

/** Labels of the section separators currently rendered, in display order. */
function separatorLabels(picker: FakeQuickPick<IQuickPickItem>): string[] {
  return picker.items.flatMap((item) =>
    'type' in item && item.type === 'separator' ? [item.label ?? ''] : [],
  )
}

function run(
  provider: FileQuickAccessProvider,
  picker: IQuickPick<IQuickPickItem>,
): { token: { isCancellationRequested: boolean }; disposables: { dispose(): void } } {
  const store: IDisposable[] = []
  const tokenState = { isCancellationRequested: false }
  const token = {
    get isCancellationRequested() {
      return tokenState.isCancellationRequested
    },
    onCancellationRequested: new Emitter<void>().event,
  } as unknown as CancellationToken
  const disposables = {
    add<T extends IDisposable>(d: T): T {
      store.push(d)
      return d
    },
    dispose() {
      while (store.length > 0) store.pop()?.dispose()
    },
  }
  provider.provide(picker, { disposables: disposables as never, token, prefix: '' })
  return { token: tokenState, disposables }
}

describe('FileQuickAccessProvider', () => {
  beforeEach(() => {
    // The workspace listing is cached (module-level, shared with @-mention) with a
    // short TTL; clear it so each test walks fresh and asserts its own calls.
    invalidateMentionFileCache()
  })
  afterEach(() => {
    invalidateMentionFileCache()
  })

  it('enables external filtering and warms the full listing once, then filters in-memory', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = ['/ws/src/a.ts', '/ws/src/b.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    expect(picker.filterExternally).toBe(true)
    expect(picker.itemNavigation).toBe(true)

    // The listing is prefetched on open (one matchAll walk), before any typing.
    await flushPromises()
    expect(fileSearch.calls).toHaveLength(1)
    expect(fileSearch.calls[0]!.matchAll).toBe(true)
    expect(fileSearch.calls[0]!.pattern).toBe('')

    // Typing filters the cached listing — no further search calls.
    picker.fireValue('a')
    expect(fileSearch.calls).toHaveLength(1)
    expect(picker.items).toHaveLength(1)
    expect(picker.items[0]).toMatchObject({ label: 'a.ts', description: 'src/a.ts' })

    picker.fireValue('b')
    expect(fileSearch.calls).toHaveLength(1)
    expect(picker.items[0]).toMatchObject({ label: 'b.ts', description: 'src/b.ts' })
  })

  it('re-runs the in-flight query once the listing lands (early keystroke not lost)', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.deferred = true
    fileSearch.resultPaths = ['/ws/src/a.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)

    // Type before the listing arrives: the picker shows the spinner, no items yet.
    picker.fireValue('a')
    expect(picker.busy).toBe(true)
    expect(picker.items).toHaveLength(0)

    // Listing lands → the current query re-runs against it.
    fileSearch.resolveAll()
    await flushPromises()
    expect(picker.busy).toBe(false)
    expect(picker.items).toHaveLength(1)
    expect(picker.items[0]).toMatchObject({ label: 'a.ts' })
  })

  it('forwards exclude globs / ignored dirs to the warm-up and caps results at 512', async () => {
    const exclude: IExcludeService = {
      _serviceBrand: undefined,
      onDidChange: new Emitter<void>().event,
      currentWatcherGlobs: [],
      isExcluded: () => false,
      getDirNameIgnores: () => ['node_modules'],
      getSearchExcludeGlobs: () => ['**/*.min.js'],
      getUseIgnoreFiles: () => true,
    }
    const { provider, fileSearch } = setup({ exclude })
    // 600 files all matching 'x' — filtering must cap the visible list at 512.
    fileSearch.resultPaths = Array.from({ length: 600 }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(fileSearch.calls[0]!.excludes).toEqual(['**/*.min.js'])
    expect(fileSearch.calls[0]!.ignore).toEqual(['node_modules'])

    picker.fireValue('x')
    // 清单分片构建落地后才会带着当前 query 重跑（慢机器上晚于上面那一轮 flush），
    // 落地前的 items 是"预热未就绪"的空列表——等结果发布后再断言 cap。
    await vi.waitFor(() => expect(picker.items).toHaveLength(512), WAIT_OPTS)
    // 512 条全部来自缓存池的内存过滤：没有退化成主进程兜底搜索（那会多一次 search）。
    expect(fileSearch.calls).toHaveLength(1)
  })

  it('prepends an exact path match for a slash query even outside the listing', async () => {
    const { provider, fileSearch } = setup({ existingFiles: ['/ws/deep/exact.ts'] })
    // The listing does NOT contain the exact file; only the exists() probe finds it.
    fileSearch.resultPaths = ['/ws/src/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('deep/exact.ts')
    await flushPromises()
    expect(picker.items[0]).toMatchObject({ label: 'exact.ts', description: 'deep/exact.ts' })
  })

  it('probes the exact path while the listing is still warming (cold cache)', async () => {
    const { provider, fileSearch } = setup({ existingFiles: ['/ws/deep/exact.ts'] })
    fileSearch.deferred = true
    fileSearch.resultPaths = ['/ws/src/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)

    // The walk hasn't landed, yet a path-shaped query resolves via the single
    // exists() probe instead of waiting for the full listing.
    picker.fireValue('deep/exact.ts')
    await flushPromises()
    expect(picker.busy).toBe(true)
    expect(picker.items[0]).toMatchObject({ label: 'exact.ts', description: 'deep/exact.ts' })

    // Once the walk lands the query re-runs against the full listing; the
    // exact-path pick stays (still probed, still not in the listing).
    fileSearch.resolveAll()
    await flushPromises()
    expect(picker.busy).toBe(false)
    expect(picker.items[0]).toMatchObject({ label: 'exact.ts', description: 'deep/exact.ts' })
  })

  it('seeds from the stale cached listing instantly, then re-runs when fresh files land', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      // First session warms the module-level listing cache.
      const first = setup()
      first.fileSearch.resultPaths = ['/ws/src/stale.ts']
      const picker1 = new FakeQuickPick<IQuickPickItem>()
      const session1 = run(first.provider, picker1)
      await flushPromises()
      session1.disposables.dispose()

      // Past the TTL the cached listing is stale.
      vi.setSystemTime(Date.now() + 60 * 60_000)

      // Second session: the revalidating walk is deferred, but the stale
      // listing still filters instantly — no spinner wait for the user.
      const second = setup()
      second.fileSearch.deferred = true
      second.fileSearch.resultPaths = ['/ws/src/fresh.ts']
      const picker2 = new FakeQuickPick<IQuickPickItem>()
      run(second.provider, picker2)

      picker2.fireValue('ts')
      expect(picker2.items.map((i) => (i as IQuickPickItem).label)).toEqual(['stale.ts'])

      second.fileSearch.resolveAll()
      await flushPromises()
      expect(picker2.items.map((i) => (i as IQuickPickItem).label)).toEqual(['fresh.ts'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards results that arrive after the token is cancelled', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.deferred = true
    fileSearch.resultPaths = ['/ws/late.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    const { token } = run(provider, picker)

    picker.fireValue('late')
    token.isCancellationRequested = true
    fileSearch.resolveAll()
    await flushPromises()
    expect(picker.items).toHaveLength(0)
  })

  it('ignores value events fired after the token is cancelled (stale snapshot dispatch)', async () => {
    // Emitter 是快照派发：controller 路由切换（如重新输入 '>'）时已先 cancel 本
    // provider 的 token，但本次 fire 里 runSearch 仍会被残留调用——此时绝不能改写
    // picker 状态，否则会覆盖新激活 provider 刚设置的 items。
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = ['/ws/src/a.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    const { token } = run(provider, picker)
    await flushPromises()

    picker.fireValue('a')
    const itemsBefore = picker.items
    expect(itemsBefore).toHaveLength(1)
    expect(picker.busy).toBe(false)

    token.isCancellationRequested = true
    picker.fireValue('>')
    expect(picker.items).toBe(itemsBefore)
    expect(picker.busy).toBe(false)
  })

  it('with no workspace, falls back to the recent files list without searching', async () => {
    const recent: IRecentFile[] = [{ uri: URI.file('/home/a.ts'), name: 'a.ts', lastOpened: 1 }]
    const { provider, fileSearch } = setup({ root: null, recent })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(fileSearch.calls).toHaveLength(0)
    expect(picker.matchOnDescription).toBe(true)
    expect(picker.itemNavigation).toBe(false)
    expect(picker.items).toHaveLength(1)
    expect(picker.items[0]).toMatchObject({ label: 'a.ts' })
  })

  it('seeds the empty query with all recent files, including those outside the workspace', async () => {
    const recent: IRecentFile[] = [
      { uri: URI.file('/ws/src/inside.ts'), name: 'inside.ts', lastOpened: 2 },
      { uri: URI.file('/elsewhere/outside.ts'), name: 'outside.ts', lastOpened: 1 },
    ]
    const { provider } = setup({ recent })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual([
      'inside.ts',
      'outside.ts',
    ])
    expect(picker.items[0]).toMatchObject({ description: 'src/inside.ts' })
    expect(picker.items[1]).toMatchObject({ description: URI.file('/elsewhere/outside.ts').fsPath })
  })

  it('accepting a pick opens through the editor resolver (custom editors win)', async () => {
    const { provider, fileSearch, resolver } = setup()
    fileSearch.resultPaths = ['/ws/doc.pdf']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('doc')
    expect(picker.items).toHaveLength(1)

    picker.fireAccept([pickItems(picker)[0]!])

    expect(resolver.opened).toHaveLength(1)
    expect(resolver.opened[0]!.uri.fsPath).toBe(URI.file('/ws/doc.pdf').fsPath)
    expect(resolver.opened[0]!.pinned).toBe(true)
  })

  it('heads the empty query with all open editors, deduping recent files by resource', async () => {
    const fileEditor = new FakeEditorInput('file', URI.file('/ws/src/a.ts'), 'a.ts')
    const preview = new FakeEditorInput(
      'markdown.preview',
      URI.parse('markdown-preview:/ws/src/a.md'),
      'Preview a.md',
    )
    const settings = new FakeEditorInput('settings', undefined, 'Settings')
    const recent: IRecentFile[] = [
      { uri: URI.file('/ws/src/a.ts'), name: 'a.ts', lastOpened: 2 },
      { uri: URI.file('/ws/other.ts'), name: 'other.ts', lastOpened: 1 },
    ]
    const { provider } = setup({ recent, openEditors: [fileEditor, preview, settings] })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    // Open editors in MRU order, then recents with the already-open a.ts dropped.
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual([
      'a.ts',
      'Preview a.md',
      'Settings',
      'other.ts',
    ])
    expect(picker.items[0]).toMatchObject({
      id: URI.file('/ws/src/a.ts').toString(),
      description: 'src/a.ts',
    })
  })

  it('matches open non-text editors while typing', async () => {
    const settings = new FakeEditorInput('settings', undefined, 'Settings')
    const { provider, fileSearch } = setup({ openEditors: [settings] })
    fileSearch.resultPaths = ['/ws/src/a.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('sett')
    expect(separatorLabels(picker)).toEqual(['Recently Opened'])
    expect(pickItems(picker).map((i) => i.label)).toEqual(['Settings'])
  })

  it('accepting a virtual editor pick activates the live editor instead of resolving', async () => {
    const settings = new FakeEditorInput('settings', undefined, 'Settings')
    const { provider, resolver, groupsFake } = setup({ openEditors: [settings] })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items[0]).toMatchObject({ label: 'Settings' })
    picker.fireAccept([pickItems(picker)[0]!])

    expect(groupsFake.activatedGroupIds).toEqual([1])
    expect(groupsFake.setActiveLog).toEqual([settings])
    expect(resolver.opened).toHaveLength(0)
  })

  it('accepting a resource-backed editor pick activates the open editor by URI', async () => {
    const fileEditor = new FakeEditorInput('file', URI.file('/ws/src/a.ts'), 'a.ts')
    const { provider, resolver, groupsFake } = setup({ openEditors: [fileEditor] })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireAccept([pickItems(picker)[0]!])

    expect(groupsFake.setActiveLog).toEqual([fileEditor])
    expect(resolver.opened).toHaveLength(0)
  })

  it('accepting a file already open in another window focuses the group that owns it', async () => {
    const fileEditor = new FakeEditorInput('file', URI.file('/ws/src/a.ts'), 'a.ts')
    const { provider, groupsFake, resolver, windowFocus } = setup({ sideEditors: [fileEditor] })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    const row = picker.items.find((item) => (item as IQuickPickItem).label === 'a.ts')
    expect(row).toBeDefined()
    picker.fireAccept([row as IQuickPickItem])

    const owningGroup = groupsFake.all[1]!
    expect(groupsFake.activatedGroupIds).toEqual([owningGroup.id])
    // Activating the group is renderer-only; the window that owns it must be
    // brought forward explicitly, or keyboard input stays in the old window.
    expect(windowFocus.focusedGroups).toEqual([owningGroup])
    expect(resolver.opened).toHaveLength(0)
  })

  it('accepting a virtual editor pick in another window focuses its owning group', async () => {
    const settings = new FakeEditorInput('settings', undefined, 'Settings')
    const { provider, groupsFake, resolver, windowFocus } = setup({ sideEditors: [settings] })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireAccept([pickItems(picker)[0]!])

    const owningGroup = groupsFake.all[1]!
    expect(groupsFake.setActiveLog).toEqual([settings])
    expect(windowFocus.focusedGroups).toEqual([owningGroup])
    expect(resolver.opened).toHaveLength(0)
  })

  it('with no workspace, lists open editors ahead of recent files', async () => {
    const settings = new FakeEditorInput('settings', undefined, 'Settings')
    const recent: IRecentFile[] = [{ uri: URI.file('/home/a.ts'), name: 'a.ts', lastOpened: 1 }]
    const { provider } = setup({ root: null, recent, openEditors: [settings] })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['Settings', 'a.ts'])
  })

  it('ctrl+accept opens to the side: a new group is created when there is only one', async () => {
    const { provider, fileSearch, resolver, groupsFake } = setup()
    fileSearch.resultPaths = ['/ws/src/b.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.keyMods = { ctrl: true, alt: false }
    run(provider, picker)
    await flushPromises()

    picker.fireValue('b')
    picker.fireAccept([pickItems(picker)[0]!])

    // addGroup appended a second group and it became the active (side) target.
    expect(groupsFake.all).toHaveLength(2)
    expect(groupsFake.activatedGroupIds).toEqual([2])
    expect(resolver.opened).toHaveLength(1)
    expect(resolver.opened[0]!.uri.fsPath).toBe(URI.file('/ws/src/b.ts').fsPath)
    expect(resolver.opened[0]!.pinned).toBe(true)
  })

  it('ctrl+accept reuses the existing side group and activates a match already open there', async () => {
    const sideEditor = new FakeEditorInput('file', URI.file('/ws/src/b.ts'), 'b.ts')
    const { provider, fileSearch, resolver, groupsFake } = setup({ sideEditors: [sideEditor] })
    fileSearch.resultPaths = ['/ws/src/b.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.keyMods = { ctrl: true, alt: false }
    run(provider, picker)
    await flushPromises()

    picker.fireValue('b')
    picker.fireAccept([pickItems(picker)[0]!])

    // Existing side group reused (no new group), matched editor activated in it.
    expect(groupsFake.all).toHaveLength(2)
    // The group already exists, so the dedupe path activates it exactly once
    // instead of hoisting an ensureSideGroup activation before the lookup.
    expect(groupsFake.activatedGroupIds).toEqual([2])
    expect(groupsFake.setActiveLog).toEqual([sideEditor])
    expect(resolver.opened).toHaveLength(0)
  })

  it('accepting a remote-ssh pick opens through the editor resolver', async () => {
    // Remote (WSL/ssh) workspaces hand out remote-ssh://<authority>/<path>
    // resources: filesystem-backed, so opening must route through the resolver
    // exactly like a local file — a `scheme !== 'file'` guard used to swallow
    // the accept silently (Ctrl+P Enter did nothing).
    const remoteUri = URI.parse('remote-ssh://wsl+Ubuntu/home/user/notes.md')
    const recent: IRecentFile[] = [{ uri: remoteUri, name: 'notes.md', lastOpened: 1 }]
    const { provider, resolver } = setup({ recent })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    const pick = picker.items.find((i) => i.id === remoteUri.toString())
    expect(pick).toBeDefined()
    picker.fireAccept([pick as IQuickPickItem])

    expect(resolver.opened).toHaveLength(1)
    expect(resolver.opened[0]!.uri.toString()).toBe(remoteUri.toString())
    expect(resolver.opened[0]!.pinned).toBe(true)
  })

  it('ctrl+accept on a remote-ssh pick opens to the side through the editor resolver', async () => {
    const remoteUri = URI.parse('remote-ssh://wsl+Ubuntu/home/user/notes.md')
    const recent: IRecentFile[] = [{ uri: remoteUri, name: 'notes.md', lastOpened: 1 }]
    const { provider, resolver, groupsFake } = setup({ recent })
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.keyMods = { ctrl: true, alt: false }
    run(provider, picker)
    await flushPromises()

    const pick = picker.items.find((i) => i.id === remoteUri.toString())
    expect(pick).toBeDefined()
    picker.fireAccept([pick as IQuickPickItem])

    expect(groupsFake.all).toHaveLength(2)
    expect(resolver.opened).toHaveLength(1)
    expect(resolver.opened[0]!.uri.toString()).toBe(remoteUri.toString())
  })

  it('ctrl+alt+accept opens a not-yet-open file in an auxiliary window, not a side group', async () => {
    const { provider, fileSearch, resolver, groupsFake, auxWindows } = setup()
    fileSearch.resultPaths = ['/ws/src/b.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.keyMods = { ctrl: true, alt: true }
    run(provider, picker)
    await flushPromises()

    picker.fireValue('b')
    picker.fireAccept([pickItems(picker)[0]!])
    await flushPromises()

    expect(auxWindows.openCalls).toHaveLength(1)
    const call = auxWindows.openCalls[0]!
    expect(call.options).toMatchObject({
      mode: 'open',
      pinned: true,
      preferOtherDisplayMaximized: true,
    })
    expect(call.editor.resource?.fsPath).toBe(URI.file('/ws/src/b.ts').fsPath)
    // The resolver only builds the input; nothing opens in the main window.
    expect(resolver.created).toHaveLength(1)
    expect(resolver.opened).toHaveLength(0)
    expect(groupsFake.all).toHaveLength(1)
    expect(groupsFake.openLog).toHaveLength(0)
  })

  it('ctrl+alt+accept on an open-editor row copies a clonable input into a new window', async () => {
    const uri = URI.file('/ws/src/a.ts')
    const fileEditor = new FakeEditorInput('file', uri, 'a.ts')
    const registration = EditorRegistry.registerEditorProvider({
      typeId: 'file',
      componentKey: 'file',
      deserialize: () => new FakeEditorInput('file', uri, 'a.ts'),
    })
    try {
      const { provider, groupsFake, auxWindows } = setup({ openEditors: [fileEditor] })
      const picker = new FakeQuickPick<IQuickPickItem>()
      picker.keyMods = { ctrl: true, alt: true }
      run(provider, picker)
      await flushPromises()

      picker.fireAccept([pickItems(picker)[0]!])
      await flushPromises()

      expect(auxWindows.openCalls).toHaveLength(1)
      expect(auxWindows.openCalls[0]!.editor).toBe(fileEditor)
      expect(auxWindows.openCalls[0]!.options).toMatchObject({
        mode: 'copy',
        source: groupsFake.all[0],
        preferOtherDisplayMaximized: true,
      })
    } finally {
      registration.dispose()
    }
  })

  it('ctrl+alt+accept on an agent session row moves it (sessions stay globally unique)', async () => {
    // AcpSessionEditorInput.TYPE_ID — literal avoids importing the heavy module.
    // Real sessions do carry a `universe:/acp/session/<id>` resource; the row
    // must still resolve through the decoded-editor path, never as a file URI.
    const sessionUri = URI.from({ scheme: 'universe', path: '/acp/session/s1' })
    const session = new FakeEditorInput('acp.session', sessionUri, 'Session')
    const { provider, groupsFake, auxWindows } = setup({ openEditors: [session] })
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.keyMods = { ctrl: true, alt: true }
    run(provider, picker)
    await flushPromises()

    expect(picker.items[0]!.id).not.toBe(sessionUri.toString())
    picker.fireAccept([pickItems(picker)[0]!])
    await flushPromises()

    expect(auxWindows.openCalls).toHaveLength(1)
    expect(auxWindows.openCalls[0]!.editor).toBe(session)
    expect(auxWindows.openCalls[0]!.options).toMatchObject({
      mode: 'move',
      source: groupsFake.all[0],
    })
  })

  it('ctrl+accept on an agent session row moves it into the side group', async () => {
    const sessionUri = URI.from({ scheme: 'universe', path: '/acp/session/s1' })
    const session = new FakeEditorInput('acp.session', sessionUri, 'Session')
    const { provider, groupsFake } = setup({ openEditors: [session] })
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.keyMods = { ctrl: true, alt: false }
    run(provider, picker)
    await flushPromises()

    picker.fireAccept([pickItems(picker)[0]!])
    await flushPromises()

    expect(groupsFake.all).toHaveLength(2)
    expect(groupsFake.all[0]!.editors).not.toContain(session)
    expect(groupsFake.all[1]!.editors).toContain(session)
  })

  it('ctrl+accept on an unresolvable virtual row leaves no empty side group', async () => {
    const { provider, groupsFake } = setup()
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.keyMods = { ctrl: true, alt: false }
    run(provider, picker)
    await flushPromises()

    picker.fireAccept([{ id: 'universe:/unrestorable', label: 'Unrestorable' }])
    await flushPromises()

    // ensureSideGroup is not called until something can actually open.
    expect(groupsFake.all).toHaveLength(1)
    expect(groupsFake.activatedGroupIds).toEqual([])
  })

  it('ctrl+alt+accept restores a just-closed editor with its exact type in the new window', async () => {
    const uri = URI.file('/ws/pic.png')
    const registration = EditorRegistry.registerEditorProvider({
      typeId: 'fake.custom.newWindow',
      componentKey: 'fake.custom.newWindow',
      deserialize: () => new FakeEditorInput('fake.custom.newWindow', uri, 'restored.custom'),
    })
    try {
      const entry: ClosedEditorEntry = {
        resource: uri,
        typeId: 'fake.custom.newWindow',
        groupId: 1,
        serializedData: { resource: uri.toString() },
        label: 'pic.png',
      }
      const { provider, resolver, groupsFake, auxWindows } = setup({ closedEntries: [entry] })
      const picker = new FakeQuickPick<IQuickPickItem>()
      picker.keyMods = { ctrl: true, alt: true }
      run(provider, picker)
      await flushPromises()

      picker.fireAccept([pickItems(picker)[0]!])
      await flushPromises()

      expect(auxWindows.openCalls).toHaveLength(1)
      expect(auxWindows.openCalls[0]!.editor.typeId).toBe('fake.custom.newWindow')
      expect(auxWindows.openCalls[0]!.options).toMatchObject({ mode: 'open' })
      expect(resolver.created).toHaveLength(0)
      expect(groupsFake.openLog).toHaveLength(0)
    } finally {
      registration.dispose()
    }
  })

  it('ctrl+alt+accept falls back to the active group when the new window cannot open', async () => {
    const { provider, fileSearch, groupsFake, auxWindows } = setup()
    auxWindows.succeed = false
    fileSearch.resultPaths = ['/ws/src/b.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.keyMods = { ctrl: true, alt: true }
    run(provider, picker)
    await flushPromises()

    picker.fireValue('b')
    picker.fireAccept([pickItems(picker)[0]!])
    await flushPromises()

    expect(auxWindows.openCalls).toHaveLength(1)
    expect(groupsFake.openLog).toHaveLength(1)
    expect(groupsFake.openLog[0]!.groupId).toBe(1)
    expect(groupsFake.openLog[0]!.editor.resource?.fsPath).toBe(URI.file('/ws/src/b.ts').fsPath)
  })
})

// ---------------------------------------------------------------------------
// Recently opened: matched history forms a top section, in MRU order
// ---------------------------------------------------------------------------

describe('FileQuickAccessProvider — recently opened section', () => {
  beforeEach(() => {
    invalidateMentionFileCache()
  })
  afterEach(() => {
    invalidateMentionFileCache()
  })

  it('puts matching recent files above ordinary matches, with section headers', async () => {
    const { provider, fileSearch } = setup({
      recent: [{ uri: URI.file('/ws/deep/recent.ts'), name: 'recent.ts', lastOpened: 1 }],
    })
    fileSearch.resultPaths = ['/ws/src/recent.ts', '/ws/src/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('recent')
    expect(separatorLabels(picker)).toEqual(['Recently Opened', 'Other Results'])
    expect(pickItems(picker).map((i) => i.label)).toEqual(['recent.ts', 'recent.ts'])
    expect(pickItems(picker).map((i) => i.description)).toEqual(['deep/recent.ts', 'src/recent.ts'])
  })

  it('orders the recent section by MRU instead of fuzzy score', async () => {
    const { provider } = setup({
      recent: [
        { uri: URI.file('/ws/verylongname.ts'), name: 'verylongname.ts', lastOpened: 2 },
        { uri: URI.file('/ws/a.ts'), name: 'a.ts', lastOpened: 1 },
      ],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    // 'a.ts' would win on fuzzy score (shorter target), but the longer name is
    // the more recent file and therefore ranks first.
    picker.fireValue('t')
    expect(separatorLabels(picker)).toEqual(['Recently Opened'])
    expect(pickItems(picker).map((i) => i.label)).toEqual(['verylongname.ts', 'a.ts'])
  })

  it('adds no section headers when only ordinary matches exist', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = ['/ws/src/a.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('a')
    expect(separatorLabels(picker)).toEqual([])
    expect(pickItems(picker).map((i) => i.label)).toEqual(['a.ts'])
  })

  it('finds a recent file outside the workspace by name while typing', async () => {
    const outside = URI.file('/elsewhere/notes.md')
    const { provider, fileSearch } = setup({
      recent: [{ uri: outside, name: 'notes.md', lastOpened: 1 }],
    })
    fileSearch.resultPaths = ['/ws/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('notes')
    expect(separatorLabels(picker)).toEqual(['Recently Opened'])
    expect(pickItems(picker)).toHaveLength(1)
    expect(pickItems(picker)[0]).toMatchObject({
      label: 'notes.md',
      description: outside.fsPath,
    })
  })

  it('re-runs the live query when the recent files list arrives late', async () => {
    const { provider, fileSearch, recent } = setup({
      recent: [{ uri: URI.file('/elsewhere/notes.md'), name: 'notes.md', lastOpened: 1 }],
      recentDeferred: true,
    })
    fileSearch.resultPaths = ['/ws/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('notes')
    expect(pickItems(picker)).toHaveLength(0)
    expect(separatorLabels(picker)).toEqual([])

    recent.resolveAll()
    await vi.waitFor(() => expect(separatorLabels(picker)).toEqual(['Recently Opened']))
    expect(pickItems(picker).map((i) => i.label)).toEqual(['notes.md'])
  })

  it('matches the recent section on the file name only when the query has no separator', async () => {
    const uri = URI.file('/ws/src/components/alpha.ts')
    const { provider, fileSearch } = setup({
      recent: [{ uri, name: 'alpha.ts', lastOpened: 1 }],
    })
    fileSearch.resultPaths = [uri.fsPath]
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    // The directory name matches only through the path, so the row stays in the
    // ordinary section (and the listing duplicate stays suppressed).
    picker.fireValue('components')
    expect(separatorLabels(picker)).toEqual([])
    expect(pickItems(picker).map((i) => i.label)).toEqual(['alpha.ts'])
  })

  it('matches the recent section through the path when the query has a separator', async () => {
    const uri = URI.file('/ws/src/components/alpha.ts')
    const { provider, fileSearch } = setup({
      recent: [{ uri, name: 'alpha.ts', lastOpened: 1 }],
    })
    fileSearch.resultPaths = [uri.fsPath]
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('components/alpha')
    expect(separatorLabels(picker)).toEqual(['Recently Opened'])
    expect(pickItems(picker)).toHaveLength(1)
    expect(pickItems(picker)[0]).toMatchObject({
      label: 'alpha.ts',
      description: 'src/components/alpha.ts',
    })
  })

  it('does not duplicate a recent file that also comes back from the fallback search', async () => {
    const uri = URI.file('/ws/src/a.ts')
    const { provider, fileSearch } = setup({
      recent: [{ uri, name: 'a.ts', lastOpened: 1 }],
    })
    fileSearch.resultPaths = [uri.fsPath, '/ws/src/b.ts']
    // Truncation drops the cached listing whole, forcing the main-process
    // fallback to produce a row for the same resource.
    fileSearch.truncateAt = 1
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('a.ts')
    await vi.waitFor(() => expect(fileSearch.calls.filter((c) => !c.matchAll)).toHaveLength(1))
    await vi.waitFor(() => expect(picker.busy).toBe(false))

    expect(separatorLabels(picker)).toEqual(['Recently Opened'])
    expect(pickItems(picker).map((i) => i.label)).toEqual(['a.ts'])
  })

  it('keeps the exact-path pick above the sections without leaving an empty header', async () => {
    const uri = URI.file('/ws/src/a.ts')
    const { provider, fileSearch } = setup({
      recent: [{ uri, name: 'a.ts', lastOpened: 1 }],
      existingFiles: [uri.fsPath],
    })
    fileSearch.resultPaths = [uri.fsPath]
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('src/a.ts')
    expect(separatorLabels(picker)).toEqual(['Recently Opened'])

    // The probe finds the same resource: it moves to the top, the recent row is
    // removed as a duplicate, and the now-empty section header disappears.
    await vi.waitFor(() => expect(separatorLabels(picker)).toEqual([]))
    expect(pickItems(picker)).toHaveLength(1)
    expect(pickItems(picker)[0]).toMatchObject({ label: 'a.ts', description: 'src/a.ts' })
  })

  it('caps selectable rows at 512 while separators are not counted', async () => {
    const { provider, fileSearch } = setup({
      recent: [{ uri: URI.file('/ws/recent-x.ts'), name: 'recent-x.ts', lastOpened: 1 }],
    })
    fileSearch.resultPaths = Array.from({ length: 600 }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('x')
    await vi.waitFor(() => expect(pickItems(picker)).toHaveLength(512))
    expect(picker.items).toHaveLength(514)
    expect(separatorLabels(picker)).toEqual(['Recently Opened', 'Other Results'])
    expect(pickItems(picker)[0]).toMatchObject({ label: 'recent-x.ts' })
  })

  it('restores the plain MRU list without headers when the query is cleared', async () => {
    const { provider, fileSearch } = setup({
      recent: [{ uri: URI.file('/ws/recent-a.ts'), name: 'recent-a.ts', lastOpened: 1 }],
    })
    fileSearch.resultPaths = ['/ws/src/zzz.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('a')
    expect(separatorLabels(picker)).toEqual(['Recently Opened'])

    picker.fireValue('')
    expect(separatorLabels(picker)).toEqual([])
    expect(pickItems(picker).map((i) => i.label)).toEqual(['recent-a.ts'])
  })

  it('keeps views out of the recent section', async () => {
    const { provider } = setup({
      views: [makeView('workbench.view.terminal.main', 'Terminal')],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('term')
    expect(separatorLabels(picker)).toEqual([])
    expect(pickItems(picker).map((i) => i.label)).toEqual(['Terminal'])
  })
})

// ---------------------------------------------------------------------------
// Large listings: chunked filtering off the keystroke + match-set narrowing
// ---------------------------------------------------------------------------

describe('FileQuickAccessProvider — large listing (chunked filter + narrowing)', () => {
  // 超过 provider 的 SYNC_FILTER_LIMIT（5000）即走分块异步路径。
  const LARGE = 6000

  beforeEach(() => {
    invalidateMentionFileCache()
  })
  afterEach(() => {
    invalidateMentionFileCache()
    vi.restoreAllMocks()
  })

  it('filters a large listing off the keystroke: async publication, still capped at 512', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = Array.from({ length: LARGE }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('x')
    // 大清单不再同步出结果：击键处理返回时列表尚未更新，busy 亮起。
    expect(picker.items).toHaveLength(0)
    expect(picker.busy).toBe(true)

    await vi.waitFor(() => expect(picker.busy).toBe(false))
    expect(picker.items).toHaveLength(512)
  })

  it('a superseding keystroke aborts the in-flight chunked scan (only the newest publishes)', async () => {
    // 每次 deadline 检查都触发让出，制造真实的多分片扫描与中途放弃。
    let t = 0
    vi.spyOn(performance, 'now').mockImplementation(() => (t += 5))
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = [
      ...Array.from({ length: LARGE / 2 }, (_, i) => `/ws/red${i}.ts`),
      ...Array.from({ length: LARGE / 2 }, (_, i) => `/ws/blue${i}.ts`),
    ]
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('red')
    picker.fireValue('blue')

    await vi.waitFor(() => expect(picker.busy).toBe(false))
    expect(picker.items).toHaveLength(512)
    for (const item of picker.items) {
      expect((item as IQuickPickItem).label.startsWith('blue')).toBe(true)
    }
  })

  it('an extending keystroke narrows over the completed match set (sync fast path)', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = [
      ...Array.from({ length: LARGE - 20 }, (_, i) => `/ws/f${i}.md`),
      ...Array.from({ length: 10 }, (_, i) => `/ws/needle-a${i}.ts`),
      ...Array.from({ length: 10 }, (_, i) => `/ws/needle-b${i}.ts`),
    ]
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('needle')
    await vi.waitFor(() => expect(picker.busy).toBe(false))
    expect(picker.items).toHaveLength(20)

    // 上一轮命中 20 条 → 追加字符后的候选池落回同步阈值内，结果同步落地。
    picker.fireValue('needleb')
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(
      Array.from({ length: 10 }, (_, i) => `needle-b${i}.ts`),
    )
  })

  it('discards a chunked scan when the token is cancelled before it publishes', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = Array.from({ length: LARGE }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    const { token } = run(provider, picker)
    await flushPromises()

    picker.fireValue('x')
    token.isCancellationRequested = true
    await flushPromises()
    await flushPromises()
    expect(picker.items).toHaveLength(0)
  })

  it('a fresh listing resets the narrowing pool (the auto re-run sees new files)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const first = setup()
      first.fileSearch.resultPaths = ['/ws/rest.ts']
      const picker1 = new FakeQuickPick<IQuickPickItem>()
      const session1 = run(first.provider, picker1)
      await flushPromises()
      session1.disposables.dispose()

      vi.setSystemTime(Date.now() + 60 * 60_000)

      const second = setup()
      second.fileSearch.deferred = true
      second.fileSearch.resultPaths = ['/ws/rest.ts', '/ws/realm.ts']
      const picker2 = new FakeQuickPick<IQuickPickItem>()
      run(second.provider, picker2)

      // Stale 池上完成一轮 're' 扫描（命中仅 rest.ts）……
      picker2.fireValue('re')
      expect(picker2.items.map((i) => (i as IQuickPickItem).label)).toEqual(['rest.ts'])

      // ……新清单落地后自动重跑同一 pattern：若收窄池未重置，realm.ts 永远出不来。
      second.fileSearch.resolveAll()
      await flushPromises()
      expect(picker2.items.map((i) => (i as IQuickPickItem).label)).toEqual(['rest.ts', 'realm.ts'])
    } finally {
      vi.useRealTimers()
    }
  })
})

// ---------------------------------------------------------------------------
// Typing debounce (SEARCH_DEBOUNCE_MS): expensive paths wait for a typing pause
// ---------------------------------------------------------------------------

describe('FileQuickAccessProvider — typing debounce', () => {
  const LARGE = 6000

  beforeEach(() => {
    invalidateMentionFileCache()
  })
  afterEach(() => {
    invalidateMentionFileCache()
    vi.restoreAllMocks()
  })

  it('small listings filter synchronously, no debounce delay', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = Array.from({ length: 100 }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('x')
    // 小池同步路径：击键处理返回时结果已落地，busy 从未亮起。
    expect(picker.items).toHaveLength(100)
    expect(picker.busy).toBe(false)
  })

  it('replaces stale rows with synchronously filtered editor hits on entering the debounce window', async () => {
    // 大池击键进防抖窗时 picker 还显示上一轮内容（如 MRU/编辑器行）；
    // filterExternally 面板不过滤，窗内按回车会接受不属于当前 query 的残留项。
    // 进窗时立即把列表换成按当前 query 同步过滤的 editor 命中（此处为不匹配，
    // 即清空），闸门过后才是文件结果。
    const unrelated = new FakeEditorInput('settings', undefined, 'Settings')
    const { provider, fileSearch } = setup({ openEditors: [unrelated] })
    fileSearch.resultPaths = Array.from({ length: LARGE }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toContain('Settings')

    picker.fireValue('x')
    expect(picker.busy).toBe(true)
    expect(picker.items.some((i) => (i as IQuickPickItem).label === 'Settings')).toBe(false)

    await vi.waitFor(() => expect(picker.busy).toBe(false), WAIT_OPTS)
    expect(picker.items.length).toBeGreaterThan(0)
  })

  it('clearing the query during the debounce window cancels the pending search', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = Array.from({ length: LARGE }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('x')
    expect(picker.busy).toBe(true)
    // 闸门过去前清空：立即回到空查询列表，且不再发布 'x' 的结果。
    picker.fireValue('')
    expect(picker.busy).toBe(false)

    await vi.waitFor(() => expect(fileSearch.calls.length).toBe(1)) // 只有开屏预热
    expect(picker.items.some((i) => (i as IQuickPickItem).label.startsWith('x'))).toBe(false)
  })

  it('publishes only the final pattern when keystrokes land inside the window', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = Array.from({ length: LARGE }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('x')
    picker.fireValue('x1')
    picker.fireValue('x12')
    // 闸门未过：列表未被改写，busy 亮起。
    expect(picker.items).toHaveLength(0)
    expect(picker.busy).toBe(true)

    await vi.waitFor(() => expect(picker.busy).toBe(false), WAIT_OPTS)
    // 只有最终 pattern 花费扫描：'x12' 命中的恰是文件名同时含 1 和 2 的那批
    // （x12.ts/x120.ts/x1200.ts…），若中途的 'x'/'x1' 也发布过，最后一屏会是 512 条。
    expect(picker.items.length).toBeGreaterThan(0)
    expect(picker.items.length).toBeLessThan(512)
    for (const item of picker.items) {
      const label = (item as IQuickPickItem).label
      expect(label.includes('1') && label.includes('2')).toBe(true)
    }
  })

  it('truncated listing: the fallback search stays off the wire until the pause', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.truncateAt = 2
    fileSearch.resultPaths = ['/ws/a.ts', '/ws/b.ts', '/ws/c.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()
    expect(fileSearch.calls).toHaveLength(1) // 开屏预热（被截断）

    picker.fireValue('c')
    // 停顿前：既不跑兜底搜索，内存池（截断后只剩 a/b）也未发布。
    expect(fileSearch.calls).toHaveLength(1)
    expect(picker.busy).toBe(true)

    await vi.waitFor(
      () => expect(fileSearch.calls.some((c) => c.matchAll !== true)).toBe(true),
      WAIT_OPTS,
    )
    await vi.waitFor(() => expect(picker.busy).toBe(false), WAIT_OPTS)
    // 兜底搜索（全树打分，不受 truncateAt 截断）把清单外的 c.ts 找了回来。
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toContain('c.ts')
    expect(fileSearch.calls.filter((c) => c.matchAll !== true)).toHaveLength(1)
  })

  it('publishes nothing when the token is cancelled inside the debounce window', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = Array.from({ length: LARGE }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    const { token } = run(provider, picker)
    await flushPromises()

    picker.fireValue('x')
    token.isCancellationRequested = true
    // 闸门回调真正跑过一遍之后，列表仍未被改写。
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(picker.items).toHaveLength(0)
  })

  it('dispose clears the debounce timer itself, not just the token gate', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = Array.from({ length: LARGE }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    const { disposables } = run(provider, picker)
    await flushPromises()

    // 捕获防抖定时器的句柄：断言 dispose 真的把它 clearTimeout 掉，而不是靠 token
    // 在闸门里拦下（两条守卫必须各自成立——只留 token 的话，任何绕过 token 的重入
    // 都会在会话结束后再发一次结果）。
    const handles = new Map<unknown, number>()
    const realSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(fn, ms, ...args)
      handles.set(handle, ms ?? 0)
      return handle
    }) as typeof setTimeout)
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    try {
      picker.fireValue('x')
      // 清单落地后提供方会带着非空 value 重跑 runSearch，大池路径这时才发出防抖定时器
      // （"预热未落地"分支不发）——等到它真的被排上，断言才有对象。
      await vi.waitFor(
        () => expect([...handles.values()].some((ms) => ms === SEARCH_DEBOUNCE_MS)).toBe(true),
        WAIT_OPTS,
      )
      const debounce = [...handles.entries()]
        .filter(([, ms]) => ms === SEARCH_DEBOUNCE_MS)
        .at(-1)?.[0]
      expect(debounce).toBeDefined()

      disposables.dispose()
      expect(clearTimeoutSpy).toHaveBeenCalledWith(debounce)
    } finally {
      setTimeoutSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
    }
  })

  it('publishes nothing when disposables fire inside the debounce window', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = Array.from({ length: LARGE }, (_, i) => `/ws/x${i}.ts`)
    const picker = new FakeQuickPick<IQuickPickItem>()
    const { disposables, token } = run(provider, picker)
    await flushPromises()

    picker.fireValue('x')
    // disposeActiveProvider 的次序：先 cancel 再 dispose。迟到的清单落地与
    // 兜底重跑都以 token 为 stale 守卫（大清单分片构造后，"清单落地晚于击键"
    // 是常态），dispose 若不先 cancel，落地重跑会在会话结束后再发一次结果。
    token.isCancellationRequested = true
    disposables.dispose()
    // disposables 清掉了定时器：闸门永远不会触发。
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(picker.items).toHaveLength(0)
  })

  it('fallback query is debounced once per pause, not once per keystroke', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.truncateAt = 2
    fileSearch.resultPaths = ['/ws/a.ts', '/ws/b.ts', '/ws/c1.ts', '/ws/c12.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('c')
    picker.fireValue('c1')
    picker.fireValue('c12')
    await vi.waitFor(
      () => expect(fileSearch.calls.some((c) => c.matchAll !== true)).toBe(true),
      WAIT_OPTS,
    )
    await vi.waitFor(() => expect(picker.busy).toBe(false), WAIT_OPTS)
    // 三次击键只换来一次兜底搜索（最终 pattern），不是三次。
    expect(fileSearch.calls.filter((c) => c.matchAll !== true)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Truncated listings: the cached pool is a subset of the workspace, so typing
// must also fall back to a scored main-process search (regression: on a
// multi-million-file workspace files outside the 100k warm-up cap could never
// be found through Ctrl+P)
// ---------------------------------------------------------------------------

describe('FileQuickAccessProvider — truncated listing (main-search fallback)', () => {
  beforeEach(() => {
    invalidateMentionFileCache()
  })
  afterEach(() => {
    invalidateMentionFileCache()
  })

  it('finds a file outside the truncated cached listing via the fallback search', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = ['/ws/src/a.ts', '/ws/src/b.ts', '/ws/deep/nested/iaction.ts']
    fileSearch.truncateAt = 2
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('iaction')
    // 兜底搜索按击键防抖，停顿后才打到主进程。
    await vi.waitFor(() => expect(fileSearch.calls).toHaveLength(2))
    await vi.waitFor(() => expect(picker.busy).toBe(false))

    expect(fileSearch.calls[1]!.pattern).toBe('iaction')
    expect(fileSearch.calls[1]!.matchAll).toBeUndefined()
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['iaction.ts'])
  })

  it('drops the truncated listing entirely and serves every hit from the fallback search', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = ['/ws/xa.ts', '/ws/xb.ts', '/ws/xc.ts']
    fileSearch.truncateAt = 2
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('x')
    // 截断清单被整份丢弃（残缺子集会把"子集外"显示成"搜不到"）：没有即时缓存命中，
    // busy 亮起等兜底搜索补齐。
    expect(picker.items).toEqual([])
    expect(picker.busy).toBe(true)

    await vi.waitFor(() => expect(picker.busy).toBe(false))
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual([
      'xa.ts',
      'xb.ts',
      'xc.ts',
    ])
  })

  it('a superseding keystroke discards the stale fallback result', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = ['/ws/xa.ts', '/ws/xb.ts', '/ws/xc.ts']
    fileSearch.truncateAt = 2
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    fileSearch.deferred = true
    picker.fireValue('xa')
    // 等防抖到期、'xa' 的兜底搜索真正在飞后，再用新击键取代它。
    await vi.waitFor(() => expect(fileSearch.calls.filter((c) => !c.matchAll)).toHaveLength(1))
    picker.fireValue('xc')
    await vi.waitFor(() => expect(fileSearch.calls.filter((c) => !c.matchAll)).toHaveLength(2))
    fileSearch.resolveAll()
    await vi.waitFor(() => expect(picker.busy).toBe(false))

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['xc.ts'])
  })

  it('never falls back when the cached listing is complete', async () => {
    const { provider, fileSearch } = setup()
    fileSearch.resultPaths = ['/ws/src/a.ts', '/ws/src/b.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('a')
    // 超过防抖窗口仍不该有第二次主进程调用。
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(fileSearch.calls).toHaveLength(1)
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['a.ts'])
  })
})

// ---------------------------------------------------------------------------
// Windows drive-letter case. The Explorer folds the drive letter to upper case
// (explorerTreeUtils.normalizeUri) while files opened before that fold — and
// every URI persisted by an older build — kept whatever the folder dialog
// returned. The same file therefore has two text forms, and any identity check
// that compares raw URI strings sees two different files: one row from the
// listing (relative description) and one from the open editor (whose relative
// computation fell back to the absolute path).
// ---------------------------------------------------------------------------

describe('FileQuickAccessProvider — Windows drive-letter case', () => {
  const ROOT = URI.file('E:/Sample Work')
  const REL = 'Source/Config/BranchDefine.json'
  const LISTING_PATH = 'E:/Sample Work/Source/Config/BranchDefine.json'
  /** Lower-case drive: the form the Explorer hands to the editor and records in
   *  the recent list. */
  const EDITOR_RESOURCE = URI.file('e:/Sample Work/Source/Config/BranchDefine.json')

  beforeEach(() => {
    invalidateMentionFileCache()
  })
  afterEach(() => {
    invalidateMentionFileCache()
  })

  it('shows one row while typing: the open editor, described by its relative path', async () => {
    const editor = new FakeEditorInput('file', EDITOR_RESOURCE, 'BranchDefine.json')
    const { provider, fileSearch } = setup({
      root: ROOT,
      platform: 'win32',
      openEditors: [editor],
    })
    fileSearch.resultPaths = [LISTING_PATH]
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('brachde')

    expect(picker.items).toHaveLength(1)
    expect(picker.items[0]).toMatchObject({
      id: EDITOR_RESOURCE.toString(),
      label: 'BranchDefine.json',
      description: REL,
    })
  })

  it('collapses an open editor and its recent entry on the empty query', async () => {
    const editor = new FakeEditorInput('file', EDITOR_RESOURCE, 'BranchDefine.json')
    const recent: IRecentFile[] = [
      { uri: URI.file(LISTING_PATH), name: 'BranchDefine.json', lastOpened: 1 },
    ]
    const { provider } = setup({ root: ROOT, platform: 'win32', openEditors: [editor], recent })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items).toHaveLength(1)
    expect(picker.items[0]).toMatchObject({ id: EDITOR_RESOURCE.toString(), description: REL })
  })

  it('does not add a second row for an exact-path probe of an open file', async () => {
    const editor = new FakeEditorInput('file', EDITOR_RESOURCE, 'BranchDefine.json')
    const { provider, fileSearch } = setup({
      root: ROOT,
      platform: 'win32',
      openEditors: [editor],
      existingFiles: [LISTING_PATH],
    })
    fileSearch.resultPaths = [LISTING_PATH]
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    // The typed absolute path is spelled the way the listing spells it — the
    // other drive-letter case than the editor's.
    picker.fireValue(LISTING_PATH)
    await flushPromises()

    expect(picker.items).toHaveLength(1)
    expect(picker.items[0]).toMatchObject({ description: REL })
  })

  it('collapses an open editor with the fallback-search hit for the same file', async () => {
    const editor = new FakeEditorInput('file', EDITOR_RESOURCE, 'BranchDefine.json')
    const { provider, fileSearch } = setup({
      root: ROOT,
      platform: 'win32',
      openEditors: [editor],
    })
    fileSearch.resultPaths = [LISTING_PATH]
    // Truncated warm-up walk: the cached listing is dropped whole, so the only
    // local rows are the editors and every file row comes from the fallback.
    fileSearch.truncateAt = 0
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    // Must be a substring of the path, not just a fuzzy-subsequence of it: the
    // fallback search filters by `includes`, so `brachde` would return no hit at
    // all and this case would pass without ever merging two rows.
    picker.fireValue('branch')
    await vi.waitFor(() => expect(fileSearch.calls).toHaveLength(2))
    await vi.waitFor(() => expect(picker.busy).toBe(false))

    expect(pickItems(picker)).toHaveLength(1)
    expect(pickItems(picker)[0]).toMatchObject({
      id: EDITOR_RESOURCE.toString(),
      description: REL,
    })
  })

  it('keeps the open editor row (not the listing row) for a file that is both', async () => {
    const editor = new FakeEditorInput('file', URI.file('/ws/src/a.ts'), 'a.ts')
    const { provider, fileSearch } = setup({ openEditors: [editor] })
    fileSearch.resultPaths = ['/ws/src/a.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('a.ts')

    // The editor row carries the resource URI as its pick id; a listing row
    // would carry the same string here, so assert the description as well —
    // losing the editor row would route activation away from the closed-stack
    // restore path used for custom editors.
    expect(pickItems(picker)).toHaveLength(1)
    expect(pickItems(picker)[0]).toMatchObject({
      id: URI.file('/ws/src/a.ts').toString(),
      description: 'src/a.ts',
    })
  })
})

// ---------------------------------------------------------------------------
// Restoring just-closed editors with their exact type (mirrors Ctrl+Shift+T)
// ---------------------------------------------------------------------------

describe('FileQuickAccessProvider — closed editor restore', () => {
  const FAKE_CUSTOM_TYPE = 'fake.custom.quickopen.test'
  const registryDisposables: IDisposable[] = []

  beforeEach(() => {
    invalidateMentionFileCache()
    registryDisposables.push(
      EditorRegistry.registerEditorProvider({
        typeId: FAKE_CUSTOM_TYPE,
        componentKey: 'fake.custom',
        deserialize: (data) => {
          const d = data as { resource?: unknown }
          if (typeof d?.resource !== 'string') return null
          return new FakeEditorInput(FAKE_CUSTOM_TYPE, URI.parse(d.resource), 'restored.custom')
        },
      }),
    )
  })

  afterEach(() => {
    invalidateMentionFileCache()
    while (registryDisposables.length > 0) registryDisposables.pop()?.dispose()
  })

  function closedEntry(resource: URI, groupId = 1, label = 'closed.editor'): ClosedEditorEntry {
    return {
      resource,
      typeId: FAKE_CUSTOM_TYPE,
      groupId,
      serializedData: {
        resource: resource.toString(),
      },
      label,
    }
  }

  it('a just-closed non-text editor stays listed in the empty query and while typing', async () => {
    const uri = URI.file('/ws/pic.png')
    const { provider, fileSearch } = setup({
      closedEntries: [closedEntry(uri, 1, 'pic.png')],
    })
    fileSearch.resultPaths = ['/ws/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items[0]).toMatchObject({
      id: uri.toString(),
      label: 'pic.png',
      description: 'pic.png',
      iconId: resourceIconId(uri),
    })

    picker.fireValue('pic')
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toContain('pic.png')
  })

  it('a closed entry with a virtual-scheme resource is listed and restored, never resolved', async () => {
    const uri = URI.parse('markdown-preview:/ws/doc.md')
    const { provider, fileSearch, resolver, groupsFake } = setup({
      closedEntries: [closedEntry(uri, 1, 'Preview doc.md')],
    })
    fileSearch.resultPaths = ['/ws/doc.md']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toContain('Preview doc.md')

    picker.fireValue('preview')
    const previewPick = picker.items.find(
      (i) => (i as IQuickPickItem).label === 'Preview doc.md',
    ) as IQuickPickItem
    // Virtual-scheme closed entries get the same resource icon as when the
    // editor is open (FileIcon resolves the basename's extension).
    expect(previewPick.iconId).toBe(resourceIconId(uri))
    picker.fireAccept([previewPick])

    expect(groupsFake.openLog).toHaveLength(1)
    expect(groupsFake.openLog[0]!.editor.typeId).toBe(FAKE_CUSTOM_TYPE)
    expect(groupsFake.openLog[0]!.editor.resource?.toString()).toBe(uri.toString())
    expect(resolver.opened).toHaveLength(0)
  })

  it('closed entries whose type has no deserialize hook are not listed (terminals…)', async () => {
    const uri = URI.file('/ws/a.term')
    const entry: ClosedEditorEntry = {
      resource: uri,
      typeId: 'fake.unregistered.quickopen.test',
      groupId: 1,
      serializedData: null,
      label: 'a.term',
    }
    const { provider, fileSearch } = setup({ closedEntries: [entry] })
    fileSearch.resultPaths = ['/ws/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).not.toContain('a.term')
  })

  it('only the newest of several closed entries for one resource is listed', async () => {
    const uri = URI.file('/ws/pic.png')
    // getClosedEditors() returns newest-first; both entries share the resource.
    const { provider, fileSearch } = setup({
      closedEntries: [closedEntry(uri, 1, 'pic-old'), closedEntry(uri, 1, 'pic-new')],
    })
    fileSearch.resultPaths = ['/ws/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toContain('pic-new')
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).not.toContain('pic-old')
  })

  it('reopening a just-closed file restores the exact editor type instead of re-resolving', async () => {
    const uri = URI.file('/ws/doc.pdf')
    const { provider, fileSearch, resolver, groupsFake, closedEditors } = setup({
      closedEntries: [closedEntry(uri)],
    })
    fileSearch.resultPaths = ['/ws/doc.pdf']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('doc')
    picker.fireAccept([pickItems(picker)[0]!])

    expect(closedEditors.takeCalls.map((u) => u.toString())).toEqual([uri.toString()])
    expect(groupsFake.openLog).toHaveLength(1)
    expect(groupsFake.openLog[0]!.groupId).toBe(1)
    expect(groupsFake.openLog[0]!.editor.typeId).toBe(FAKE_CUSTOM_TYPE)
    expect(groupsFake.openLog[0]!.editor.resource?.toString()).toBe(uri.toString())
    expect(groupsFake.openLog[0]!.options).toMatchObject({ activate: true, pinned: true })
    expect(resolver.opened).toHaveLength(0)
  })

  // The reported scenario: closing a file dropped it below every view the user
  // had touched at some point, however long ago. Its recency slot survives the
  // close, so it must rank by recency like everything else.
  it('keeps a just-closed editor at its recency slot instead of after the views', async () => {
    const uri = URI.file('/ws/pic.png')
    const searchView = makeView('workbench.view.search.main', 'Search')
    const { provider, fileSearch } = setup({
      closedEntries: [closedEntry(uri, 1, 'pic.png')],
      views: [searchView],
      recentTargetsOrder: [
        { kind: 'closedEditor', editorId: uri.toString() },
        { kind: 'view', descriptor: searchView },
      ],
    })
    fileSearch.resultPaths = ['/ws/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['pic.png', 'Search'])
  })

  it('skips a recency slot no closed entry backs, leaving the rest in order', async () => {
    const uri = URI.file('/ws/pic.png')
    const searchView = makeView('workbench.view.search.main', 'Search')
    const { provider, fileSearch } = setup({
      closedEntries: [closedEntry(uri, 1, 'pic.png')],
      views: [searchView],
      recentTargetsOrder: [
        { kind: 'closedEditor', editorId: 'file:///ws/ghost.ts' },
        { kind: 'closedEditor', editorId: uri.toString() },
        { kind: 'view', descriptor: searchView },
      ],
    })
    fileSearch.resultPaths = ['/ws/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['pic.png', 'Search'])
  })

  it('orders closed editors by recency with no workspace open either', async () => {
    const uri = URI.file('/ws/pic.png')
    const searchView = makeView('workbench.view.search.main', 'Search')
    const { provider } = setup({
      root: null,
      closedEntries: [closedEntry(uri, 1, 'pic.png')],
      views: [searchView],
      recentTargetsOrder: [
        { kind: 'closedEditor', editorId: uri.toString() },
        { kind: 'view', descriptor: searchView },
      ],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['pic.png', 'Search'])
  })

  it('restores the closed image type even while the same file stays open as text', async () => {
    const uri = URI.file('/ws/pic.png')
    const textEditor = new FakeEditorInput('file', uri, 'pic.png')
    const { provider, resolver, groupsFake, closedEditors } = setup({
      openEditors: [textEditor],
      closedEntries: [closedEntry(uri, 1, 'pic.png')],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    // The pick id collides with the open text tab's — one row is listed, but
    // accepting it restores the closed editor type (closed-first), it does not
    // merely activate the surviving text tab.
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['pic.png'])
    picker.fireAccept([pickItems(picker)[0]!])

    expect(closedEditors.takeCalls).toHaveLength(1)
    expect(groupsFake.openLog).toHaveLength(1)
    expect(groupsFake.openLog[0]!.editor.typeId).toBe(FAKE_CUSTOM_TYPE)
    expect(groupsFake.setActiveLog).toHaveLength(0)
    expect(resolver.opened).toHaveLength(0)
  })

  it('falls back to the resolver when the closed entry cannot be deserialized', async () => {
    const uri = URI.file('/ws/doc.pdf')
    const entry: ClosedEditorEntry = {
      resource: uri,
      typeId: 'fake.unregistered.quickopen.test',
      groupId: 1,
      serializedData: null,
      label: 'doc.pdf',
    }
    const { provider, fileSearch, resolver, groupsFake } = setup({ closedEntries: [entry] })
    fileSearch.resultPaths = ['/ws/doc.pdf']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('doc')
    picker.fireAccept([pickItems(picker)[0]!])

    expect(groupsFake.openLog).toHaveLength(0)
    expect(resolver.opened).toHaveLength(1)
    expect(resolver.opened[0]!.uri.toString()).toBe(uri.toString())
  })

  it('a virtual-scheme pick with no restorable closed entry never falls back to the resolver', async () => {
    // Restart-shaped scenario: a stale universe:/acp/session/<guid> entry
    // (e.g. from a persisted list) is accepted while the closed stack has
    // nothing for it. Resolving it would fabricate an empty FileEditorInput
    // tab labelled with the raw guid — the exact bug this guards against.
    const uri = URI.parse('universe:/acp/session/3f2a-guid')
    const recent: IRecentFile[] = [{ uri, name: 'My Session', lastOpened: 1 }]
    const { provider, fileSearch, resolver, groupsFake } = setup({ recent })
    fileSearch.resultPaths = ['/ws/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    const pick = picker.items.find((i) => (i as IQuickPickItem).label === 'My Session')
    expect(pick).toBeDefined()
    picker.fireAccept([pick as IQuickPickItem])

    expect(resolver.opened).toHaveLength(0)
    expect(groupsFake.openLog).toHaveLength(0)
    expect(groupsFake.setActiveLog).toHaveLength(0)
  })

  it('a virtual-scheme closed entry that fails to deserialize does not fall back to the resolver', async () => {
    const uri = URI.parse('universe:/gitGraph')
    const entry: ClosedEditorEntry = {
      resource: uri,
      typeId: FAKE_CUSTOM_TYPE,
      groupId: 1,
      serializedData: { poison: true },
      label: 'Git Graph',
    }
    const { provider, fileSearch, resolver, groupsFake, closedEditors } = setup({
      closedEntries: [entry],
    })
    // The poisoned payload lacks `resource`, so the provider deserializes to
    // null: the restore path fails after consuming the entry — the resolver
    // must still not run for a virtual-scheme URI.
    fileSearch.resultPaths = ['/ws/other.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    const pick = picker.items.find((i) => (i as IQuickPickItem).label === 'Git Graph')
    expect(pick).toBeDefined()
    picker.fireAccept([pick as IQuickPickItem])

    expect(closedEditors.takeCalls).toHaveLength(1)
    expect(resolver.opened).toHaveLength(0)
    expect(groupsFake.openLog).toHaveLength(0)
  })

  it('restores into the active group when the entry group no longer exists', async () => {
    const uri = URI.file('/ws/doc.pdf')
    const { provider, fileSearch, groupsFake } = setup({
      closedEntries: [closedEntry(uri, 999)],
    })
    fileSearch.resultPaths = ['/ws/doc.pdf']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('doc')
    picker.fireAccept([pickItems(picker)[0]!])

    expect(groupsFake.openLog).toHaveLength(1)
    expect(groupsFake.openLog[0]!.groupId).toBe(1)
    expect(groupsFake.activatedGroupIds).toEqual([1])
  })

  it('restores into the CURRENT active group even when the entry was closed in another group', async () => {
    const uri = URI.file('/ws/doc.pdf')
    const { provider, fileSearch, groupsFake } = setup({
      sideEditors: [new FakeEditorInput('file', URI.file('/ws/other.txt'), 'other.txt')],
      closedEntries: [closedEntry(uri, 1)],
    })
    // The user moved to group 2 since (closed stack entries may be arbitrarily
    // old — they persist across restarts). Quick open must follow the focus:
    // the recorded groupId must not teleport the file back to group 1.
    groupsFake.groups.activateGroup(groupsFake.all[1] as unknown as IEditorGroup)
    fileSearch.resultPaths = ['/ws/doc.pdf']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('doc')
    picker.fireAccept([pickItems(picker)[0]!])

    expect(groupsFake.openLog).toHaveLength(1)
    expect(groupsFake.openLog[0]!.groupId).toBe(2)
    expect(groupsFake.openLog[0]!.editor.typeId).toBe(FAKE_CUSTOM_TYPE)
    expect(groupsFake.activatedGroupIds.at(-1)).toBe(2)
  })

  it('with no workspace, closed entries are listed and restore with pinned: false', async () => {
    const uri = URI.file('/home/doc.pdf')
    const { provider, groupsFake } = setup({
      root: null,
      closedEntries: [closedEntry(uri, 1, 'doc.pdf')],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toContain('doc.pdf')

    const docPick = picker.items.find(
      (i) => (i as IQuickPickItem).label === 'doc.pdf',
    ) as IQuickPickItem
    picker.fireAccept([docPick])

    expect(groupsFake.openLog).toHaveLength(1)
    expect(groupsFake.openLog[0]!.editor.typeId).toBe(FAKE_CUSTOM_TYPE)
    expect(groupsFake.openLog[0]!.options).toMatchObject({ activate: true, pinned: false })
  })

  it('ctrl+accept restores the closed editor into the side group', async () => {
    const uri = URI.file('/ws/doc.pdf')
    const { provider, fileSearch, resolver, groupsFake, closedEditors } = setup({
      closedEntries: [closedEntry(uri)],
    })
    fileSearch.resultPaths = ['/ws/doc.pdf']
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.keyMods = { ctrl: true, alt: false }
    run(provider, picker)
    await flushPromises()

    picker.fireValue('doc')
    picker.fireAccept([pickItems(picker)[0]!])

    // A new side group was created and received the restored editor.
    expect(closedEditors.takeCalls).toHaveLength(1)
    expect(groupsFake.all).toHaveLength(2)
    expect(groupsFake.openLog).toHaveLength(1)
    expect(groupsFake.openLog[0]!.groupId).toBe(2)
    expect(groupsFake.openLog[0]!.editor.typeId).toBe(FAKE_CUSTOM_TYPE)
    expect(groupsFake.openLog[0]!.options).toMatchObject({ activate: true, pinned: true })
    expect(resolver.opened).toHaveLength(0)
  })
})

describe('FileQuickAccessProvider — views as switch targets', () => {
  beforeEach(() => invalidateMentionFileCache())

  /** Selectable rows only — section separators also carry a label. */
  const rows = (picker: FakeQuickPick<IQuickPickItem>): IQuickPickItem[] => pickItems(picker)

  it('seeds views into the empty-query list between editors and recent files', async () => {
    const { provider, fileSearch } = setup({
      views: [makeView('workbench.view.terminal.main', 'Terminal')],
      recent: [{ uri: URI.file('/ws/a.ts'), name: 'a.ts', lastOpened: 1 }],
    })
    fileSearch.resultPaths = ['/ws/a.ts']
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    // Empty-query rows: editors and views interleave by recency (no editors
    // open here), then recent files. The view row carries its container label
    // as description.
    expect(rows(picker).map((i) => i.label)).toEqual(['Terminal', 'a.ts'])
    expect(rows(picker).find((i) => i.label === 'Terminal')).toMatchObject({
      description: 'Terminal',
      removable: false,
    })

    picker.fireValue('termin')
    await flushPromises()
    expect(rows(picker).find((i) => i.label === 'Terminal')).toMatchObject({
      description: 'Terminal',
      removable: false,
    })
  })

  it('keeps view MRU order in the empty-query list', async () => {
    // getRecentViews returns most-recent-first; the picker must preserve that
    // order rather than re-sort alphabetically.
    const { provider } = setup({
      views: [
        makeView('workbench.view.zeta.main', 'Zeta'),
        makeView('workbench.view.alpha.main', 'Alpha'),
        makeView('workbench.view.middle.main', 'Middle'),
      ],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(rows(picker).map((i) => i.label)).toEqual(['Zeta', 'Alpha', 'Middle'])
  })

  it('interleaves editors and views by recency at the head of the empty-query list', async () => {
    // The reported scenario: an editor is open, the user clicks into the search
    // view, then hits Ctrl+P. Because the search view is the most-recently
    // focused target, it must outrank every editor — editors and views are not
    // grouped into separate segments but interleaved by getRecentTargets order.
    const editor = new FakeEditorInput('file', URI.file('/ws/src/a.ts'), 'a.ts')
    const searchView = makeView('workbench.view.search.main', 'Search')
    const otherView = makeView('workbench.view.output.main', 'Output')
    const { provider } = setup({
      openEditors: [editor],
      views: [searchView, otherView],
      recentTargetsOrder: [
        { kind: 'view', descriptor: searchView },
        {
          kind: 'editor',
          editor,
          group: { id: 1 } as unknown as IEditorGroup,
        },
        { kind: 'view', descriptor: otherView },
      ],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    expect(rows(picker).map((i) => i.label)).toEqual(['Search', 'a.ts', 'Output'])
  })

  it('orders fuzzy-equal view hits by MRU rather than alphabetically', async () => {
    // Both views match the query with the same fuzzy score (exact prefix hit on
    // the label), so the score alone cannot order them — without the MRU
    // tie-breaker the picker would fall back to path length/alphabetical and
    // 'Alpha' would outrank 'Zulu'.
    const { provider } = setup({
      views: [
        makeView('workbench.view.zulu.main', 'Zulu panel'),
        makeView('workbench.view.alpha.main', 'Alpha panel'),
      ],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('panel')
    await flushPromises()
    expect(rows(picker).map((i) => i.label)).toEqual(['Zulu panel', 'Alpha panel'])
  })

  it('matches a view by its container label, not just its own name', async () => {
    const { provider } = setup({ views: [makeView('workbench.view.output.main', 'Output')] })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    // 'Output' sits in the Terminal container in this fixture; searching by the
    // container name must still reach it.
    picker.fireValue('Terminal')
    await flushPromises()
    expect(rows(picker).some((i) => i.label === 'Output')).toBe(true)
  })

  it('accepting a view row focuses that view instead of opening a resource', async () => {
    const { provider, layout, resolver, windowFocus } = setup({
      views: [makeView('workbench.view.terminal.main', 'Terminal')],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    picker.fireValue('termin')
    await flushPromises()
    picker.fireAccept([rows(picker).find((i) => i.label === 'Terminal')!])

    // focusView 已负责把主窗口带到前台（LayoutService 测试覆盖），provider 不再抢着聚焦。
    expect(windowFocus.focusMainWindowCalls).toBe(0)
    expect(layout.focusedViews).toEqual(['workbench.view.terminal.main'])
    // Never routed through the editor resolver — a view id is not a URI.
    expect(resolver.opened).toHaveLength(0)
  })

  it('lists views with no workspace open, where they are the main switch target', async () => {
    const { provider, layout } = setup({
      root: null,
      views: [makeView('workbench.view.terminal.main', 'Terminal')],
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    run(provider, picker)
    await flushPromises()

    const view = rows(picker).find((i) => i.label === 'Terminal')
    expect(view).toBeDefined()
    picker.fireAccept([view!])
    expect(layout.focusedViews).toEqual(['workbench.view.terminal.main'])
  })
})
