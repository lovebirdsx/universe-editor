/*---------------------------------------------------------------------------------------------
 *  Focus routing into the Git Graph commit list.
 *
 *  Repro for "Git Graph opened while loading, focus never reaches the list":
 *  the listbox only exists in the loaded state, yet an activation focus request
 *  arrives while `Loading…` is up. The old one-shot flag was consumed by the
 *  first load and never survived a second full reload (the SCM-selected repo is
 *  restored from storage after boot and mirrors into the graph), so the list
 *  came back without focus and needed an extra Escape (focus active editor
 *  group) to recover.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import {
  CommandsRegistry,
  Event,
  ICommandService,
  IDialogService,
  INotificationService,
  IQuickInputService,
  IStorageService,
  IViewDescriptorService,
  IViewsService,
  InstantiationService,
  ServiceCollection,
  observableValue,
  type IDisposable,
  type IEditorGroup,
  type IEditorInput,
} from '@universe-editor/platform'
import {
  GitGraphCommands,
  type GitGraphCommitDto,
  type GitGraphLoadResult,
  type GitGraphRepoDto,
} from '@universe-editor/extensions-common'
import { GitGraphEditorInput } from '../../../services/editor/GitGraphEditorInput.js'
import { IScmService } from '../../../services/extensions/ScmService.js'
import { gitGraphViewState } from '../../../services/gitGraph/gitGraphViewState.js'
import { scmViewState } from '../../scm/scmViewState.js'
import { _clearGraphPayloadCacheForTests } from '../../scm/commitChanges/graphPayloadCache.js'
import { ServicesContext } from '../../useService.js'
import { EditorGroupContext } from '../../editor/EditorGroupContext.js'
import { GitGraphEditor } from '../GitGraphEditor.js'

const GROUP_ID = 7
const MAIN_REPO: GitGraphRepoDto = { root: 'G:/repo/main', name: 'main' }
const SUB_REPO: GitGraphRepoDto = { root: 'G:/repo/sub', name: 'sub' }

function makeCommit(hash: string): GitGraphCommitDto {
  return {
    hash,
    parents: [],
    author: 'tester',
    email: 't@example.com',
    date: 1,
    message: `commit ${hash.slice(0, 7)}`,
    heads: [],
    tags: [],
    remotes: [],
    stash: null,
    worktrees: [],
  }
}

function makeResult(): GitGraphLoadResult {
  return {
    commits: [makeCommit('a'.repeat(40)), makeCommit('b'.repeat(40))],
    head: 'a'.repeat(40),
    headName: 'main',
    moreAvailable: false,
    uncommittedChanges: 0,
    baseline: null,
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function makeServices(executeCommand: ReturnType<typeof vi.fn>): InstantiationService {
  const services = new ServiceCollection()
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand,
    onWillExecuteCommand: Event.None,
    onDidExecuteCommand: Event.None,
  } as unknown as ICommandService)
  services.set(IScmService, {
    _serviceBrand: undefined,
    sourceControls: observableValue('test.sourceControls', []),
    changeInputBoxValue: vi.fn(),
    setExtHost: vi.fn(),
    resetSourceControls: vi.fn(),
  } as unknown as IScmService)
  services.set(IDialogService, {
    _serviceBrand: undefined,
    confirm: vi.fn().mockResolvedValue({ confirmed: false }),
    prompt: vi.fn().mockResolvedValue(undefined),
  } as unknown as IDialogService)
  services.set(IStorageService, {
    _serviceBrand: undefined,
    get: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    onDidChangeWorkspaceScope: Event.None,
  } as unknown as IStorageService)
  services.set(IViewsService, {
    _serviceBrand: undefined,
    openViewContainer: vi.fn(),
  } as unknown as IViewsService)
  services.set(IViewDescriptorService, {
    _serviceBrand: undefined,
    setViewCollapsed: vi.fn(),
  } as unknown as IViewDescriptorService)
  services.set(IQuickInputService, {
    _serviceBrand: undefined,
    pick: vi.fn().mockResolvedValue(undefined),
  } as unknown as IQuickInputService)
  services.set(INotificationService, {
    _serviceBrand: undefined,
    notify: vi.fn(),
  } as unknown as INotificationService)
  return new InstantiationService(services)
}

interface RenderOptions {
  readonly input?: GitGraphEditorInput
  /** Per-call getCommits promise; omitted → resolves immediately with makeResult(). */
  readonly getCommits?: (call: number) => Promise<GitGraphLoadResult>
  readonly repos?: readonly GitGraphRepoDto[]
}

function renderEditor(options: RenderOptions = {}) {
  let getCommitsCalls = 0
  const executeCommand = vi.fn(async (id: string) => {
    switch (id) {
      case GitGraphCommands.getCommits:
        return options.getCommits
          ? options.getCommits(getCommitsCalls++)
          : ((getCommitsCalls++, makeResult()) as never)
      case GitGraphCommands.getRepos:
        return (options.repos ?? [MAIN_REPO]) as never
      case GitGraphCommands.getCommitDetails:
        return undefined
      case GitGraphCommands.getBranches:
        return undefined
      default:
        return undefined
    }
  })
  const input = options.input ?? new GitGraphEditorInput()
  const group = { id: GROUP_ID, onDidActiveEditorChange: Event.None } as unknown as IEditorGroup
  const utils = render(
    <ServicesContext.Provider value={makeServices(executeCommand)}>
      <EditorGroupContext.Provider value={group}>
        <GitGraphEditor input={input as IEditorInput} />
      </EditorGroupContext.Provider>
    </ServicesContext.Provider>,
  )
  return { ...utils, input, executeCommand }
}

async function flush(): Promise<void> {
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 8; i++) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }
}

function scrollBody(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="gitGraph-scrollBody"]')
}

function searchBox(container: HTMLElement): HTMLInputElement {
  return container.querySelector<HTMLInputElement>('input[aria-label="Search commits…"]')!
}

let graphCommandStub: IDisposable
beforeEach(() => {
  graphCommandStub = CommandsRegistry.registerCommand(GitGraphCommands.getCommits, () => undefined)
})

afterEach(() => {
  cleanup()
  graphCommandStub.dispose()
  gitGraphViewState._resetForTests()
  scmViewState.setSelectedRepo(undefined)
  _clearGraphPayloadCacheForTests()
  vi.clearAllMocks()
})

describe('GitGraphEditor focus routing', () => {
  it('declines while loading so the group body can take focus, then focuses the list', async () => {
    const first = deferred<GitGraphLoadResult>()
    const { input, container } = renderEditor({ getCommits: () => first.promise })
    await flush()

    expect(scrollBody(container)).toBeNull()
    // Not handled yet: the caller must fall back to the group body instead of
    // believing focus moved somewhere it did not.
    expect(input.focus(GROUP_ID)).toBe(false)

    act(() => first.resolve(makeResult()))
    await flush()

    expect(document.activeElement).toBe(scrollBody(container))
  })

  it('requests issued before the editor mounts are consumed once the list renders', async () => {
    const first = deferred<GitGraphLoadResult>()
    const input = new GitGraphEditorInput()
    // Activation focus / workspace restore can ask before the React tree exists.
    expect(input.focus(GROUP_ID)).toBe(false)

    const { container } = renderEditor({ input, getCommits: () => first.promise })
    await flush()
    expect(scrollBody(container)).toBeNull()

    act(() => first.resolve(makeResult()))
    await flush()

    expect(document.activeElement).toBe(scrollBody(container))
  })

  it('does not steal focus from the search box when loading finishes', async () => {
    const first = deferred<GitGraphLoadResult>()
    const { input, container } = renderEditor({ getCommits: () => first.promise })
    await flush()

    input.focus(GROUP_ID)
    const search = searchBox(container)
    search.focus()
    expect(document.activeElement).toBe(search)

    act(() => first.resolve(makeResult()))
    await flush()

    expect(document.activeElement).toBe(search)
  })

  it('does not steal focus back on unrelated renders after a successful focus', async () => {
    const { input, container } = renderEditor()
    await flush()

    const body = scrollBody(container)!
    expect(input.focus(GROUP_ID)).toBe(true)

    const search = searchBox(container)
    search.focus()
    expect(document.activeElement).toBe(search)

    // Any graph render used to re-run the deferred-focus effect because the flag
    // was left armed after the synchronous focus.
    fireEvent.keyDown(body, { key: 'ArrowDown' })
    await flush()

    expect(document.activeElement).toBe(search)
  })

  it('keeps focus on the list across an SCM-selected-repo full reload', async () => {
    const first = deferred<GitGraphLoadResult>()
    const second = deferred<GitGraphLoadResult>()
    // StrictMode re-runs the initial load effect, so keep returning the same
    // deferred until the test explicitly moves on to the reload.
    let current = first.promise
    const { input, container } = renderEditor({
      repos: [MAIN_REPO, SUB_REPO],
      getCommits: () => current,
    })
    await flush()

    act(() => first.resolve(makeResult()))
    await flush()

    const body = scrollBody(container)
    expect(body).not.toBeNull()
    body!.focus()
    expect(input.focus(GROUP_ID)).toBe(true)

    // Consume the old one-shot flag with an ordinary render before the reload.
    fireEvent.keyDown(body!, { key: 'ArrowDown' })
    await flush()
    expect(document.activeElement).toBe(body)

    // SCM restores a non-default repo from storage after boot; the mirror starts
    // a second full load, which unmounts the focused list.
    current = second.promise
    act(() => scmViewState.setSelectedRepo(SUB_REPO.root))
    await flush()
    expect(scrollBody(container)).toBeNull()

    act(() => second.resolve(makeResult()))
    await flush()

    expect(document.activeElement).toBe(scrollBody(container))
  })

  it('clears the loading spinner when a background revalidate supersedes the initial load', async () => {
    const first = deferred<GitGraphLoadResult>()
    const second = deferred<GitGraphLoadResult>()
    let calls = 0
    const { container } = renderEditor({
      getCommits: () => (calls++ === 0 ? first.promise : second.promise),
    })
    await flush()

    // The first page is still in flight. Toggling an option starts a silent
    // revalidate that bumps the fetch sequence and owns the result from here on;
    // the superseded load must still be able to retire the loading spinner.
    const toggleRemotes = container.querySelector<HTMLButtonElement>('button[aria-pressed]')!
    fireEvent.click(toggleRemotes)
    await flush()

    act(() => first.resolve(makeResult()))
    await flush()
    expect(container.textContent).not.toContain('Loading…')

    act(() => second.resolve(makeResult()))
    await flush()
    expect(container.querySelector('[data-testid="gitGraph-commitCount"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Loading…')
    expect(scrollBody(container)).not.toBeNull()
  })

  it('keeps the toolbar refresh button focusable while a refresh is in flight', async () => {
    const second = deferred<GitGraphLoadResult>()
    let calls = 0
    const { container } = renderEditor({
      getCommits: () => (calls++ === 0 ? Promise.resolve(makeResult()) : second.promise),
    })
    await flush()

    const refresh = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
    refresh.focus()
    fireEvent.click(refresh)
    await flush()

    // Native `disabled` drops focus to the body; the busy state must stay focusable.
    expect(refresh.disabled).toBe(false)
    expect(refresh.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(refresh)

    act(() => second.resolve(makeResult()))
    await flush()
    expect(refresh.getAttribute('aria-disabled')).toBeNull()
    expect(document.activeElement).toBe(refresh)
  })
})
