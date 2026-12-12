/*---------------------------------------------------------------------------------------------
 *  Focus routing into the Perforce Graph change list. Mirrors the Git Graph
 *  focus tests: the listbox is unmounted while `Loading…` shows, and a full
 *  reload must not lose the activation focus request.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import {
  Event,
  ICommandService,
  IStorageService,
  IViewDescriptorService,
  IViewsService,
  InstantiationService,
  ServiceCollection,
  observableValue,
  type IEditorGroup,
  type IEditorInput,
} from '@universe-editor/platform'
import {
  PerforceGraphCommands,
  type P4GraphLoadResult,
  type P4GraphRepoDto,
} from '@universe-editor/extensions-common'
import { PerforceGraphEditorInput } from '../../../services/editor/PerforceGraphEditorInput.js'
import { IScmService } from '../../../services/extensions/ScmService.js'
import { getPerforceGraphViewState } from '../../../services/perforceGraph/perforceGraphViewState.js'
import { _clearGraphPayloadCacheForTests } from '../../scm/commitChanges/graphPayloadCache.js'
import { ServicesContext } from '../../useService.js'
import { EditorGroupContext } from '../../editor/EditorGroupContext.js'
import { PerforceGraphEditor } from '../PerforceGraphEditor.js'

const GROUP_ID = 7
const REPO: P4GraphRepoDto = { root: 'C:/ws/main', name: 'alice-ws' }

function makeResult(): P4GraphLoadResult {
  return {
    changes: [
      {
        id: '4521',
        parents: [],
        author: 'alice',
        client: 'alice-ws',
        date: 1,
        message: 'Fix widget',
        body: 'Fix widget',
      },
    ],
    head: '4521',
    headClient: 'alice-ws',
    moreAvailable: false,
    pendingCount: 0,
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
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
  return new InstantiationService(services)
}

function renderEditor(options: { getChanges: () => Promise<P4GraphLoadResult> }) {
  const executeCommand = vi.fn(async (id: string) => {
    switch (id) {
      case PerforceGraphCommands.getChanges:
        return options.getChanges() as never
      case PerforceGraphCommands.getRepos:
        return [REPO] as never
      default:
        return undefined
    }
  })
  const input = new PerforceGraphEditorInput()
  const group = { id: GROUP_ID } as unknown as IEditorGroup
  const utils = render(
    <ServicesContext.Provider value={makeServices(executeCommand)}>
      <EditorGroupContext.Provider value={group}>
        <PerforceGraphEditor input={input as IEditorInput} />
      </EditorGroupContext.Provider>
    </ServicesContext.Provider>,
  )
  return { ...utils, input }
}

async function flush(): Promise<void> {
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 8; i++) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }
}

function scrollBody(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="perforceGraph-scrollBody"]')
}

afterEach(() => {
  cleanup()
  const view = getPerforceGraphViewState('universe:/perforceGraph')
  view.result = null
  view.selection = []
  view.repos = []
  view.selectedRepo = null
  view.wholeRepo = false
  view.searchQuery = ''
  _clearGraphPayloadCacheForTests()
  vi.clearAllMocks()
})

describe('PerforceGraphEditor focus routing', () => {
  it('declines while loading and focuses the list when the load finishes', async () => {
    const first = deferred<P4GraphLoadResult>()
    const { input, container } = renderEditor({ getChanges: () => first.promise })
    await flush()

    expect(scrollBody(container)).toBeNull()
    expect(input.focus(GROUP_ID)).toBe(false)

    act(() => first.resolve(makeResult()))
    await flush()

    expect(document.activeElement).toBe(scrollBody(container))
  })

  it('recovers the list focus after a full reload unmounts it', async () => {
    const first = deferred<P4GraphLoadResult>()
    const second = deferred<P4GraphLoadResult>()
    let current = first.promise
    const { input, container } = renderEditor({ getChanges: () => current })
    await flush()

    act(() => first.resolve(makeResult()))
    await flush()

    expect(input.focus(GROUP_ID)).toBe(true)
    const body = scrollBody(container)!
    expect(document.activeElement).toBe(body)

    current = second.promise
    act(() => getPerforceGraphViewState('universe:/perforceGraph').refresh?.())
    await flush()
    expect(scrollBody(container)).toBeNull()

    act(() => second.resolve(makeResult()))
    await flush()

    expect(document.activeElement).toBe(scrollBody(container))
  })
})
