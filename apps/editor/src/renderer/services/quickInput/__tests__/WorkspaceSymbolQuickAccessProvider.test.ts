/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for WorkspaceSymbolQuickAccessProvider: no live search on an empty
 *  query (no provider call, no busy spinner), VSCode-parity reuse of the last
 *  search's results on an empty query (in-session and across picker sessions),
 *  debounced queries whose cancellation token reaches the language provider,
 *  superseded-query and hide cancellation, and the word-under-cursor default
 *  filter prefill.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CancellationTokenSource,
  Emitter,
  IEditorGroupsService,
  IInstantiationService,
  ILoggerService,
  IUriIdentityService,
  IWorkspaceService,
  InstantiationService,
  NullLogger,
  ServiceCollection,
  URI,
  UriIdentityService,
  type CancellationToken,
  type IDisposable,
  type IKeyMods,
  type IQuickInputButton,
  type IQuickPickItemButtonEvent,
  type IQuickPick,
  type IQuickPickItem,
  type IWorkspace,
  type EditorInput,
  type QuickPickInput,
  type QuickPickPresentation,
} from '@universe-editor/platform'
import { ILanguageFeaturesService } from '../../languageFeatures/LanguageFeaturesService.js'
import type { WorkspaceSymbolEntry } from '../../languageFeatures/typescript/lspMonacoConvert.js'
import { FileEditorInput } from '../../editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../editor/FileEditorRegistry.js'
import {
  IAuxiliaryEditorWindowService,
  type OpenEditorInNewWindowOptions,
  type OpenEditorInNewWindowResult,
} from '../../windows/auxiliaryEditorWindowService.js'

vi.mock('../../../workbench/editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: { ensureInitialized: () => Promise.resolve({}) },
}))
vi.mock('../../languageFeatures/typescript/lspMonacoConvert.js', () => ({
  workspaceSymbolsToEntries: (symbols: readonly WorkspaceSymbolEntry[] | null) => symbols ?? [],
}))

const {
  WorkspaceSymbolQuickAccessProvider,
  _resetLastResultsForTests,
  WORKSPACE_SYMBOL_PROVIDER_TIMEOUT_MS,
} = await import('../providers/WorkspaceSymbolQuickAccessProvider.js')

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

function entry(
  name: string,
  containerName = '',
  uri = 'file:///ws/a.ts',
  line = 1,
): WorkspaceSymbolEntry {
  return {
    name,
    containerName,
    kind: 11,
    uri: URI.parse(uri),
    range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
  } as unknown as WorkspaceSymbolEntry
}

interface QueryCall {
  query: string
  token: CancellationToken
}

function setup(
  symbols: readonly WorkspaceSymbolEntry[] = [entry('foo')],
  options?: { pending?: boolean; rootPath?: string; hangingProviders?: number },
) {
  const calls: QueryCall[] = []
  const hangingCalls: QueryCall[] = []
  const providers: { provideWorkspaceSymbols: (q: string, t: CancellationToken) => unknown }[] = [
    {
      provideWorkspaceSymbols: (query: string, token: CancellationToken) => {
        calls.push({ query, token })
        // pending: never settles, simulating a slow language server so tests
        // can observe the in-flight token's cancellation.
        return options?.pending
          ? new Promise<readonly WorkspaceSymbolEntry[]>(() => {})
          : Promise.resolve(symbols)
      },
    },
  ]
  // A second provider that never settles: the markdown workspace-symbol scan on a
  // giant depot behaves exactly like this (it walks the whole tree over RPC).
  for (let i = 0; i < (options?.hangingProviders ?? 0); i++) {
    providers.push({
      provideWorkspaceSymbols: (query: string, token: CancellationToken) => {
        hangingCalls.push({ query, token })
        return new Promise<readonly WorkspaceSymbolEntry[]>(() => {})
      },
    })
  }
  const langFeatures = {
    getWorkspaceSymbolProviders: () => providers,
  }
  const services = new ServiceCollection()
  services.set(IWorkspaceService, {
    current: { folder: URI.file(options?.rootPath ?? '/ws'), name: 'ws' } as IWorkspace,
  } as never)
  services.set(IEditorGroupsService, { groups: [] } as never)
  services.set(ILanguageFeaturesService, langFeatures as never)
  services.set(IUriIdentityService, new UriIdentityService('linux'))
  services.set(ILoggerService, { createLogger: () => new NullLogger() } as never)
  const inst = new InstantiationService(services)
  services.set(IInstantiationService, inst as unknown as IInstantiationService)
  const provider = inst.createInstance(WorkspaceSymbolQuickAccessProvider)
  return { provider, calls, hangingCalls }
}

function run(
  provider: InstanceType<typeof WorkspaceSymbolQuickAccessProvider>,
  picker: FakeQuickPick<IQuickPickItem>,
): IDisposable {
  const store: IDisposable[] = []
  const tokenSource = new CancellationTokenSource()
  const disposables = {
    add<T extends IDisposable>(d: T): T {
      store.push(d)
      return d
    },
    dispose() {
      while (store.length > 0) store.pop()?.dispose()
      tokenSource.cancel()
      tokenSource.dispose()
    },
  }
  provider.provide(picker, {
    disposables: disposables as never,
    token: tokenSource.token,
    prefix: '#',
  })
  return disposables
}

const DEBOUNCE_MS = 160

describe('WorkspaceSymbolQuickAccessProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    _resetLastResultsForTests()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not search on open with an empty query: no provider call, no busy, empty list', async () => {
    const { provider, calls } = setup()
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 3)
    expect(calls).toEqual([])
    expect(picker.busy).toBe(false)
    expect(picker.items).toEqual([])
  })

  it('clearing the filter after a settled search shows its cached results (VSCode parity)', async () => {
    const { provider, calls } = setup([entry('foo'), entry('bar')])
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(0)

    picker.fireValue('#foo')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(0)
    // Only 'foo' survives the filter; 'bar' is in the raw cache though.
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['foo'])

    picker.fireValue('#')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2)
    // No new search: the cached raw results reappear in original order.
    expect(calls).toHaveLength(1)
    expect(picker.busy).toBe(false)
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['foo', 'bar'])
  })

  it('shows the last search results when reopened with an empty query (VSCode parity)', async () => {
    const first = setup([entry('foo'), entry('bar')])
    const picker1 = new FakeQuickPick<IQuickPickItem>()
    picker1.value = '#'
    const session1 = run(first.provider, picker1)
    await vi.advanceTimersByTimeAsync(0)

    picker1.fireValue('#foo')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    await vi.advanceTimersByTimeAsync(0)
    expect(first.calls).toHaveLength(1)
    session1.dispose()

    // Reopen: a fresh provider instance (as the controller creates per open)
    // reuses the cached results without a new provider call.
    const second = setup()
    const picker2 = new FakeQuickPick<IQuickPickItem>()
    picker2.value = '#'
    run(second.provider, picker2)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 3)

    expect(second.calls).toEqual([])
    expect(picker2.busy).toBe(false)
    expect(picker2.items.map((i) => (i as IQuickPickItem).label)).toEqual(['foo', 'bar'])
  })

  it('does not reuse results cached under a different workspace root', async () => {
    const first = setup([entry('foo')])
    const picker1 = new FakeQuickPick<IQuickPickItem>()
    picker1.value = '#'
    run(first.provider, picker1)
    await vi.advanceTimersByTimeAsync(0)

    picker1.fireValue('#foo')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    await vi.advanceTimersByTimeAsync(0)
    expect(first.calls).toHaveLength(1)

    const second = setup([entry('foo')], { rootPath: '/other' })
    const picker2 = new FakeQuickPick<IQuickPickItem>()
    picker2.value = '#'
    run(second.provider, picker2)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 3)
    expect(second.calls).toEqual([])
    expect(picker2.items).toEqual([])
  })

  it('queries the providers after the debounce once the filter is non-empty', async () => {
    const { provider, calls } = setup([entry('foo'), entry('barFoo')])
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(0)

    picker.fireValue('#foo')
    expect(calls).toEqual([]) // debounced, not yet sent
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls.map((c) => c.query)).toEqual(['foo'])
    await vi.advanceTimersByTimeAsync(0)

    expect(picker.busy).toBe(false)
    // Exact-prefix match outranks the substring match.
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['foo', 'barFoo'])
  })

  it('renders a fast provider immediately instead of waiting for a hanging one', async () => {
    // Regression (giant depot): the '#' picker used to Promise.all every provider,
    // so the markdown workspace scan — which walks the whole tree over RPC and
    // effectively never returns — swallowed the TypeScript results and left the
    // spinner up forever ("No results" + endless progress bar).
    const { provider, calls, hangingCalls } = setup([entry('SendNpcMail')], {
      hangingProviders: 1,
    })
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(0)

    picker.fireValue('#sendnpc')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls.map((c) => c.query)).toEqual(['sendnpc'])
    expect(hangingCalls.map((c) => c.query)).toEqual(['sendnpc'])
    await vi.advanceTimersByTimeAsync(0)

    // The fast provider's result is on screen even though the other never settled.
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['SendNpcMail'])
    // Still busy: one provider is genuinely outstanding.
    expect(picker.busy).toBe(true)
  })

  it('clears busy once a hanging provider hits its timeout', async () => {
    const { provider, hangingCalls } = setup([entry('SendNpcMail')], { hangingProviders: 1 })
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(0)

    picker.fireValue('#sendnpc')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    await vi.advanceTimersByTimeAsync(0)
    expect(picker.busy).toBe(true)

    await vi.advanceTimersByTimeAsync(WORKSPACE_SYMBOL_PROVIDER_TIMEOUT_MS + 50)
    expect(picker.busy).toBe(false)
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['SendNpcMail'])
    // The timed-out provider is told to stop so it cannot keep burning the host.
    expect(hangingCalls[0]!.token.isCancellationRequested).toBe(true)
  })

  it('cancels the in-flight query when a newer keystroke supersedes it', async () => {
    const { provider, calls } = setup([entry('foo')], { pending: true })
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(0)

    picker.fireValue('#fo')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    picker.fireValue('#foo')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)

    expect(calls.map((c) => c.query)).toEqual(['fo', 'foo'])
    expect(calls[0]!.token.isCancellationRequested).toBe(true)
    expect(calls[1]!.token.isCancellationRequested).toBe(false)
  })

  it('clearing the filter cancels the in-flight query and empties the list without a new search', async () => {
    const { provider, calls } = setup([entry('foo')], { pending: true })
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(0)

    picker.fireValue('#foo')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls).toHaveLength(1)

    picker.fireValue('#')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.token.isCancellationRequested).toBe(true)
    expect(picker.busy).toBe(false)
    expect(picker.items).toEqual([])
  })

  it('cancels the in-flight query when the provider is disposed (hide / prefix switch)', async () => {
    const { provider, calls } = setup([entry('foo')], { pending: true })
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    const disposables = run(provider, picker)
    await vi.advanceTimersByTimeAsync(0)

    picker.fireValue('#foo')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls).toHaveLength(1)

    disposables.dispose()
    expect(calls[0]!.token.isCancellationRequested).toBe(true)
  })

  it('starts an initial query when the picker opens with a prefilled filter', async () => {
    const { provider, calls } = setup()
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#foo'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls.map((c) => c.query)).toEqual(['foo'])
  })

  it('starts an initial query when the prefill lands after provide without an event', async () => {
    // QuickInputService's value setter doesn't fire onDidChangeValue, so the
    // controller's '#' prefill (set after provide) is invisible to the change
    // listener; the provider re-reads picker.value once its async init settles.
    const { provider, calls } = setup()
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    run(provider, picker)
    picker.value = '#TestValue'
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls.map((c) => c.query)).toEqual(['TestValue'])
  })

  it('queries providers with the last segment of a qualified filter', async () => {
    const { provider, calls } = setup([entry('DispatchEvent', 'UiRenderServiceAdapter')])
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#UiRenderServiceAdapter.Dis'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls.map((c) => c.query)).toEqual(['Dis'])
    await vi.advanceTimersByTimeAsync(0)
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['DispatchEvent'])
  })

  it('filters qualified results by container and shows the container in the description', async () => {
    const { provider } = setup([
      entry('DispatchEvent', 'UiRenderServiceAdapter'),
      entry('DispatchEvent', 'OtherAdapter'),
      entry('bar', 'UiRenderServiceAdapter'),
    ])
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#UiRenderServiceAdapter.DispatchEvent'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    await vi.advanceTimersByTimeAsync(0)

    expect(picker.items).toHaveLength(1)
    const item = picker.items[0] as IQuickPickItem
    expect(item.label).toBe('DispatchEvent')
    expect(item.description).toContain('UiRenderServiceAdapter')
    expect(item.description).toContain('a.ts')
  })

  it('keeps markdown headings self-qualified by matching the full entry name', async () => {
    const { provider } = setup([entry('# Foo.DispatchEvent', '', 'file:///ws/readme.md')])
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#Foo.Dis'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    await vi.advanceTimersByTimeAsync(0)
    expect(picker.items.map((i) => (i as IQuickPickItem).label)).toEqual(['# Foo.DispatchEvent'])
  })

  it('does not query or spin on a trailing separator, and cancels the in-flight query', async () => {
    const { provider, calls } = setup([entry('foo')], { pending: true })
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(0)

    picker.fireValue('#foo')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls).toHaveLength(1)

    picker.fireValue('#Foo.')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.token.isCancellationRequested).toBe(true)
    expect(picker.busy).toBe(false)
    expect(picker.items).toEqual([])
  })

  it('keeps sending non-identifier filters unchanged', async () => {
    const { provider, calls } = setup([entry('foo-bar')])
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#foo-bar'
    run(provider, picker)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(calls.map((c) => c.query)).toEqual(['foo-bar'])
  })
})

describe('WorkspaceSymbolQuickAccessProvider.defaultFilterValue', () => {
  afterEach(() => {
    FileEditorRegistry._resetForTests()
  })

  function setupWithEditor(
    editor: object,
  ): InstanceType<typeof WorkspaceSymbolQuickAccessProvider> {
    const input = new FileEditorInput(URI.file('/ws/a.ts'), {} as never)
    FileEditorRegistry.register(input, editor as never)
    const services = new ServiceCollection()
    services.set(IWorkspaceService, {
      current: { folder: URI.file('/ws'), name: 'ws' } as IWorkspace,
    } as never)
    services.set(IEditorGroupsService, {
      groups: [],
      activeGroup: { activeEditor: input },
    } as never)
    services.set(ILanguageFeaturesService, { getWorkspaceSymbolProviders: () => [] } as never)
    services.set(IUriIdentityService, new UriIdentityService('linux'))
    services.set(ILoggerService, { createLogger: () => new NullLogger() } as never)
    const inst = new InstantiationService(services)
    services.set(IInstantiationService, inst as unknown as IInstantiationService)
    return inst.createInstance(WorkspaceSymbolQuickAccessProvider)
  }

  it('uses the single-line selection when there is one', () => {
    const provider = setupWithEditor({
      getModel: () => ({ getValueInRange: () => 'selectedSymbol' }),
      getSelection: () => ({
        isEmpty: () => false,
        startLineNumber: 3,
        endLineNumber: 3,
      }),
    })
    expect(provider.defaultFilterValue).toBe('selectedSymbol')
  })

  it('falls back to the word under the cursor when the selection is empty', () => {
    const provider = setupWithEditor({
      getModel: () => ({ getWordAtPosition: () => ({ word: 'wordUnderCursor' }) }),
      getSelection: () => ({
        isEmpty: () => true,
        getPosition: () => ({ lineNumber: 1, column: 5 }),
      }),
    })
    expect(provider.defaultFilterValue).toBe('wordUnderCursor')
  })

  it('returns undefined for a multi-line selection', () => {
    const provider = setupWithEditor({
      getModel: () => ({ getValueInRange: () => 'a\nb' }),
      getSelection: () => ({
        isEmpty: () => false,
        startLineNumber: 1,
        endLineNumber: 3,
      }),
    })
    expect(provider.defaultFilterValue).toBeUndefined()
  })
})

describe('WorkspaceSymbolQuickAccessProvider open targets', () => {
  afterEach(() => {
    vi.useRealTimers()
    FileEditorRegistry._resetForTests()
  })

  function makeGroups() {
    const log: Array<{ groupId: number; editor: EditorInput }> = []
    const list: Array<{
      id: number
      editors: EditorInput[]
      activeEditor: EditorInput | undefined
      isLocked: boolean
      openEditor(editor: EditorInput): void
      findEditor(editor: EditorInput): EditorInput | undefined
      setActive(editor: EditorInput): void
      pinEditor(): void
    }> = []
    let nextId = 1
    const makeGroup = () => {
      const id = nextId++
      const group = {
        id,
        editors: [] as EditorInput[],
        activeEditor: undefined as EditorInput | undefined,
        isLocked: false,
        openEditor(editor: EditorInput) {
          log.push({ groupId: id, editor })
          group.editors.push(editor)
          group.activeEditor = editor
        },
        findEditor(editor: EditorInput) {
          return group.editors.find((existing) => existing.id === editor.id)
        },
        setActive(editor: EditorInput) {
          group.activeEditor = editor
        },
        pinEditor() {},
      }
      list.push(group)
      return group
    }
    const main = makeGroup()
    let active = main
    return {
      list,
      log,
      service: {
        get groups() {
          return list
        },
        get activeGroup() {
          return active
        },
        get activeGroupForOpen() {
          return active
        },
        get openTargetGroup() {
          return active
        },
        activateGroup(group: { id: number }) {
          const found = list.find((g) => g.id === group.id)
          if (found) active = found
        },
        findGroup(_scope: unknown, source: { id: number }) {
          const index = list.findIndex((g) => g.id === source.id)
          return list[index + 1]
        },
        addGroup(source: { id: number }) {
          const index = list.findIndex((g) => g.id === source.id)
          const created = makeGroup()
          // Keep creation order: the side group follows its source.
          list.splice(list.indexOf(created), 1)
          list.splice(index + 1, 0, created)
          return created
        },
      },
    }
  }

  function setupForOpen() {
    const groups = makeGroups()
    const openCalls: Array<{
      editor: EditorInput
      options: OpenEditorInNewWindowOptions | undefined
    }> = []
    const aux = {
      openCalls,
      succeed: true,
      async openEditorInNewWindow(
        editor: EditorInput,
        options?: OpenEditorInNewWindowOptions,
      ): Promise<OpenEditorInNewWindowResult> {
        openCalls.push({ editor, options })
        if (aux.succeed) return { ok: true, window: undefined as never, editor }
        return { ok: false, reason: 'error' }
      },
    }
    const services = new ServiceCollection()
    services.set(IWorkspaceService, {
      current: { folder: URI.file('/ws'), name: 'ws' } as IWorkspace,
    } as never)
    services.set(IEditorGroupsService, groups.service as never)
    services.set(ILanguageFeaturesService, {
      getWorkspaceSymbolProviders: () => [
        { provideWorkspaceSymbols: () => Promise.resolve([entry('foo')]) },
      ],
    } as never)
    services.set(IUriIdentityService, new UriIdentityService('linux'))
    services.set(ILoggerService, { createLogger: () => new NullLogger() } as never)
    services.set(IAuxiliaryEditorWindowService, aux as unknown as IAuxiliaryEditorWindowService)
    const inst = new InstantiationService(services)
    services.set(IInstantiationService, inst as unknown as IInstantiationService)
    const provider = inst.createInstance(WorkspaceSymbolQuickAccessProvider)
    return { provider, groups, aux }
  }

  async function acceptSymbol(
    setup: ReturnType<typeof setupForOpen>,
    keyMods: IKeyMods,
  ): Promise<FakeQuickPick<IQuickPickItem>> {
    const picker = new FakeQuickPick<IQuickPickItem>()
    picker.value = '#foo'
    run(setup.provider, picker)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(picker.items.length).toBeGreaterThan(0)
    picker.keyMods = keyMods
    picker.fireAccept([picker.items[0] as IQuickPickItem])
    await vi.advanceTimersByTimeAsync(0)
    return picker
  }

  it('ctrl+accept opens the symbol in the side group', async () => {
    vi.useFakeTimers()
    const setup = setupForOpen()
    await acceptSymbol(setup, { ctrl: true, alt: false })

    expect(setup.groups.list).toHaveLength(2)
    expect(setup.groups.log).toHaveLength(1)
    expect(setup.groups.log[0]!.groupId).toBe(2)
    const input = setup.groups.log[0]!.editor
    expect(input).toBeInstanceOf(FileEditorInput)
    expect((input as FileEditorInput).resource.toString()).toBe('file:///ws/a.ts')
    input.dispose()
  })

  it('ctrl+alt+accept opens the symbol in an auxiliary window', async () => {
    vi.useFakeTimers()
    const setup = setupForOpen()
    await acceptSymbol(setup, { ctrl: true, alt: true })

    expect(setup.aux.openCalls).toHaveLength(1)
    expect(setup.aux.openCalls[0]!.options).toMatchObject({
      mode: 'open',
      pinned: true,
      preferOtherDisplayMaximized: true,
    })
    expect(setup.aux.openCalls[0]!.editor).toBeInstanceOf(FileEditorInput)
    // The main window is left untouched.
    expect(setup.groups.list).toHaveLength(1)
    expect(setup.groups.log).toHaveLength(0)
    setup.aux.openCalls[0]!.editor.dispose()
  })

  it('ctrl+alt+accept falls back to the active group when the window cannot open', async () => {
    vi.useFakeTimers()
    const setup = setupForOpen()
    setup.aux.succeed = false
    await acceptSymbol(setup, { ctrl: true, alt: true })

    expect(setup.aux.openCalls).toHaveLength(1)
    expect(setup.groups.log).toHaveLength(1)
    expect(setup.groups.log[0]!.groupId).toBe(1)
    setup.groups.log[0]!.editor.dispose()
  })
})
