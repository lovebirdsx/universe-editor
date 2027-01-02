/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/workbench/timeline/TimelineView.tsx
 *
 *  Covers the inline row actions: commit/revision rows get an "Open Commit"
 *  button (whole item DTO as the command argument, the extension handler needs
 *  item.command.arguments[0].uri) next to the pre-existing "Open in Graph"
 *  button; working-tree rows get neither.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  ContextKeyService,
  Emitter,
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  InstantiationService,
  MenuId,
  MenuRegistry,
  observableValue,
  ServiceCollection,
  URI,
  type IEditorInput,
} from '@universe-editor/platform'
import type {
  ITimelineDto,
  ITimelineItemDto,
  ITimelineOptionsDto,
} from '@universe-editor/extensions-common'
import { ServicesContext } from '../../useService.js'
import { IEditorViewTargetService } from '../../../services/editor/EditorViewTargetService.js'
import { FileEditorInput } from '../../../services/editor/FileEditorInput.js'
import {
  ITimelineService,
  type ITimelineChange,
  type ITimelineProviderModel,
  type ITimelineService as ITimelineServiceType,
} from '../../../services/timeline/TimelineService.js'
import { TimelineView } from '../TimelineView.js'

const FILE_URI = URI.file('/repo/file.txt')

function makeGitCommitItem(): ITimelineItemDto {
  return {
    handle: 'git-history|abc123',
    source: 'git-history',
    id: 'abc123',
    label: 'fix crash',
    timestamp: 2000,
    themeIcon: 'git-commit',
    contextValue: 'git:file:commit',
    command: {
      command: 'git.timeline.openDiff',
      title: 'Open Changes',
      arguments: [{ uri: FILE_URI.toString(), currentHash: 'abc123', previousHash: 'def456' }],
    },
  }
}

function makeGitWorkingItem(): ITimelineItemDto {
  return {
    handle: 'git-history|working',
    source: 'git-history',
    label: 'Uncommitted Changes',
    timestamp: 3000,
    contextValue: 'git:file:working',
  }
}

function makePerforceRevItem(): ITimelineItemDto {
  return {
    handle: 'perforce-history|12345',
    source: 'perforce-history',
    id: '12345',
    label: 'tweak config',
    timestamp: 1000,
    contextValue: 'perforce:file:rev',
    command: {
      command: 'perforce.timeline.openDiff',
      title: 'Open Changes',
      arguments: [{ uri: FILE_URI.toString(), rev: 12345 }],
    },
  }
}

function setup(items: ITimelineItemDto[]) {
  const provider: ITimelineProviderModel = {
    handle: 1,
    id: 'git-history',
    label: 'Git History',
    schemes: ['file'],
  }
  const pinnedUri = observableValue<URI | undefined>('t.pinned', undefined)
  const timelineChange = new Emitter<ITimelineChange>()
  disposables.push(timelineChange)
  const timelineService = {
    _serviceBrand: undefined,
    providers: observableValue<readonly ITimelineProviderModel[]>('t.providers', [provider]),
    onDidChangeTimeline: timelineChange.event,
    uri: observableValue<URI | undefined>('t.uri', FILE_URI),
    pinnedUri,
    followUri: vi.fn(),
    getTimeline: vi.fn(
      async (
        _handle: number,
        _target: URI,
        _options?: ITimelineOptionsDto,
      ): Promise<ITimelineDto> => ({ source: provider.id, items: [...items] }),
    ),
  }
  const executeCommand = vi.fn()
  const targetEditor = observableValue<IEditorInput | undefined>('t.targetEditor', undefined)
  const services = new ServiceCollection()
  services.set(ITimelineService, timelineService as unknown as ITimelineServiceType)
  services.set(IEditorViewTargetService, {
    _serviceBrand: undefined,
    targetGroup: observableValue('t.targetGroup', { id: 1 } as never),
    targetEditor,
  } as never)
  services.set(ICommandService, { _serviceBrand: undefined, executeCommand } as never)
  services.set(IConfigurationService, { _serviceBrand: undefined, get: () => undefined } as never)
  const contextKeyService = new ContextKeyService()
  services.set(IContextKeyService, contextKeyService)
  const instantiation = new InstantiationService(services)
  disposables.push(contextKeyService)
  return { executeCommand, instantiation, timelineService, targetEditor, timelineChange }
}

async function renderView(instantiation: InstantiationService): Promise<void> {
  render(
    <ServicesContext.Provider value={instantiation}>
      <TimelineView />
    </ServicesContext.Provider>,
  )
  // loadFirstPage awaits the provider pages before pushing rows into the tree.
  await act(async () => {})
}

const disposables: Array<{ dispose(): void }> = []

afterEach(() => {
  cleanup()
  while (disposables.length > 0) disposables.pop()?.dispose()
})

describe('TimelineView — inline row actions', () => {
  it('renders Open Commit and Open in Graph buttons on a git commit row', async () => {
    const { instantiation } = setup([makeGitCommitItem()])
    await renderView(instantiation)

    const openCommit = screen.getByRole('button', { name: 'Open Commit' })
    const openGraph = screen.getByRole('button', { name: 'Open in Git Graph' })
    // VSCode inline order: viewCommit before the graph action.
    expect(openCommit.compareDocumentPosition(openGraph)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('runs git.timeline.viewCommit with the whole item when Open Commit is clicked', async () => {
    const item = makeGitCommitItem()
    const { executeCommand, instantiation } = setup([item])
    await renderView(instantiation)

    act(() => fireEvent.click(screen.getByRole('button', { name: 'Open Commit' })))

    expect(executeCommand).toHaveBeenCalledTimes(1)
    expect(executeCommand).toHaveBeenCalledWith('git.timeline.viewCommit', item)
  })

  it('runs perforce.timeline.viewCommit with the whole item on a perforce rev row', async () => {
    const item = makePerforceRevItem()
    const { executeCommand, instantiation } = setup([item])
    await renderView(instantiation)

    expect(screen.getByRole('button', { name: 'Open in Perforce Graph' })).toBeTruthy()
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Open Commit' })))

    expect(executeCommand).toHaveBeenCalledTimes(1)
    expect(executeCommand).toHaveBeenCalledWith('perforce.timeline.viewCommit', item)
  })

  it('renders no inline action on a working-tree row', async () => {
    const { instantiation } = setup([makeGitWorkingItem()])
    await renderView(instantiation)

    expect(screen.getByText('Uncommitted Changes')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open Commit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open in Git Graph' })).toBeNull()
  })

  it('keeps Open in Graph running the graph command with just the commit id', async () => {
    const item = makeGitCommitItem()
    const { executeCommand, instantiation } = setup([item])
    await renderView(instantiation)

    act(() => fireEvent.click(screen.getByRole('button', { name: 'Open in Git Graph' })))

    expect(executeCommand).toHaveBeenCalledTimes(1)
    expect(executeCommand).toHaveBeenCalledWith('_workbench.openGitGraph', item.id)
  })

  it('keeps the selected row while the same file reloads', async () => {
    const item = makeGitCommitItem()
    const { instantiation, timelineService, timelineChange } = setup([item])
    await renderView(instantiation)

    const selected = () =>
      screen.getByText(item.label).closest('[role="treeitem"]')?.getAttribute('aria-selected')
    act(() => fireEvent.click(screen.getByText(item.label)))
    expect(selected()).toBe('true')

    // Provider registration / repo refresh re-fetches the same file: the old
    // rows stay mounted while the request is in flight so the model keeps
    // the selection, and the refetched list must not drop it either.
    const reload = deferred<ITimelineDto>()
    timelineService.getTimeline.mockImplementation(async () => reload.promise)
    act(() => {
      timelineChange.fire({ source: 'git-history', uri: FILE_URI, reset: true })
    })
    expect(selected()).toBe('true')

    await act(async () => {
      reload.resolve({ source: 'git-history', items: [item] })
    })
    expect(selected()).toBe('true')
  })
})

describe('TimelineView — view target', () => {
  it('re-points followUri when the view target editor changes', async () => {
    const { instantiation, timelineService, targetEditor } = setup([makeGitCommitItem()])
    await renderView(instantiation)
    timelineService.followUri.mockClear()

    const input = instantiation.createInstance(FileEditorInput, URI.file('/repo/other.txt'))
    act(() => targetEditor.set(input, undefined))

    expect(timelineService.followUri).toHaveBeenCalledTimes(1)
    expect(timelineService.followUri).toHaveBeenCalledWith(input.resource)
  })

  it('ignores target changes while pinned', async () => {
    const { instantiation, timelineService, targetEditor } = setup([makeGitCommitItem()])
    timelineService.pinnedUri.set(FILE_URI, undefined)
    await renderView(instantiation)
    timelineService.followUri.mockClear()

    const input = instantiation.createInstance(FileEditorInput, URI.file('/repo/other.txt'))
    act(() => targetEditor.set(input, undefined))

    expect(timelineService.followUri).not.toHaveBeenCalled()
  })
})

describe('TimelineView — targeted opens', () => {
  async function focusCommitRow(item: ITimelineItemDto): Promise<ReturnType<typeof setup>> {
    const ctx = setup([item])
    await renderView(ctx.instantiation)
    fireEvent.click(screen.getByText(item.label))
    ctx.executeCommand.mockClear()
    return ctx
  }

  it('Ctrl+Enter passes the side target to the item command', async () => {
    const item = makeGitCommitItem()
    const { executeCommand } = await focusCommitRow(item)

    fireEvent.keyDown(screen.getByRole('tree', { name: 'Timeline' }), {
      key: 'Enter',
      ctrlKey: true,
    })

    expect(executeCommand).toHaveBeenCalledTimes(1)
    expect(executeCommand).toHaveBeenCalledWith(
      item.command!.command,
      item.command!.arguments![0],
      {
        pinned: true,
        openTarget: 'side',
      },
    )
  })

  it('Alt+Enter passes the new-window target', async () => {
    const item = makePerforceRevItem()
    const { executeCommand } = await focusCommitRow(item)

    fireEvent.keyDown(screen.getByRole('tree', { name: 'Timeline' }), {
      key: 'Enter',
      altKey: true,
    })

    expect(executeCommand).toHaveBeenCalledTimes(1)
    expect(executeCommand).toHaveBeenCalledWith(
      item.command!.command,
      item.command!.arguments![0],
      {
        pinned: true,
        openTarget: 'newWindow',
      },
    )
  })

  it('Alt+clicking a file row opens the diff in a new window', async () => {
    const item = makeGitCommitItem()
    const ctx = setup([item])
    await renderView(ctx.instantiation)

    fireEvent.click(screen.getByText(item.label), { altKey: true, detail: 1 })

    expect(ctx.executeCommand).toHaveBeenCalledTimes(1)
    expect(ctx.executeCommand).toHaveBeenCalledWith(
      item.command!.command,
      item.command!.arguments![0],
      {
        pinned: true,
        openTarget: 'newWindow',
      },
    )
  })

  it('plain Enter keeps the original argument list', async () => {
    const item = makeGitCommitItem()
    const { executeCommand } = await focusCommitRow(item)

    fireEvent.keyDown(screen.getByRole('tree', { name: 'Timeline' }), { key: 'Enter' })

    expect(executeCommand).toHaveBeenCalledWith(item.command!.command, item.command!.arguments![0])
  })
})

describe('TimelineView — load more across target switches', () => {
  it('lets the new target load more while the old page request is still pending', async () => {
    const OTHER_URI = URI.file('/repo/other.txt')
    const oldItem: ITimelineItemDto = {
      ...makeGitCommitItem(),
      handle: 'git-history|a',
      id: 'a',
      label: 'old commit',
    }
    const newItem: ITimelineItemDto = {
      ...makeGitCommitItem(),
      handle: 'git-history|b',
      id: 'b',
      label: 'new commit',
    }
    const newNextItem: ITimelineItemDto = {
      ...makeGitCommitItem(),
      handle: 'git-history|b2',
      id: 'b2',
      label: 'next page commit',
    }
    const { instantiation, timelineService } = setup([oldItem])
    const oldMore = deferred<ITimelineDto>()
    const newMore = deferred<ITimelineDto>()
    timelineService.getTimeline.mockImplementation(async (_handle, target, options) => {
      const isNewTarget = target.toString() === OTHER_URI.toString()
      if (!isNewTarget) {
        if (options?.cursor === 'a1') return oldMore.promise
        return { source: 'git-history', items: [oldItem], cursor: 'a1' }
      }
      if (options?.cursor === 'b1') return newMore.promise
      return { source: 'git-history', items: [newItem], cursor: 'b1' }
    })

    await renderView(instantiation)
    act(() => fireEvent.click(screen.getByText('Load more')))
    expect(timelineService.getTimeline).toHaveBeenLastCalledWith(
      1,
      FILE_URI,
      expect.objectContaining({ cursor: 'a1' }),
    )
    expect(screen.queryByText('Load more')).toBeNull()

    // Switch files while the old load-more request is still in flight.
    act(() => timelineService.uri.set(OTHER_URI, undefined))
    await act(async () => {})

    expect(screen.getByText('new commit')).toBeTruthy()
    expect(screen.getByText('Load more')).toBeTruthy()
    act(() => fireEvent.click(screen.getByText('Load more')))
    expect(timelineService.getTimeline).toHaveBeenLastCalledWith(
      1,
      OTHER_URI,
      expect.objectContaining({ cursor: 'b1' }),
    )

    // The superseded request settling must not clear the new request's busy state.
    await act(async () => {
      oldMore.resolve({ source: 'git-history', items: [oldItem] })
    })
    expect(screen.queryByText('Load more')).toBeNull()

    await act(async () => {
      newMore.resolve({ source: 'git-history', items: [newNextItem] })
    })
    expect(screen.getByText('next page commit')).toBeTruthy()
    expect(screen.getByText('new commit')).toBeTruthy()
  })
})

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('TimelineView — context menu', () => {
  function register(id: string, title: string): void {
    disposables.push(
      MenuRegistry.addMenuItem(MenuId.TimelineItemContext, {
        command: id,
        title,
        group: '1_open',
      }),
    )
  }

  it('Ctrl+Enter on the row command passes its inner argument and the side target', async () => {
    const item = makeGitCommitItem()
    const { executeCommand, instantiation } = setup([item])
    register(item.command!.command, 'Open Changes')
    await renderView(instantiation)

    fireEvent.contextMenu(screen.getByText('fix crash'))
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Open Changes' }))
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })

    expect(executeCommand).toHaveBeenCalledTimes(1)
    expect(executeCommand).toHaveBeenCalledWith(
      item.command!.command,
      item.command!.arguments![0],
      { pinned: true, openTarget: 'side' },
    )
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('other menu commands still receive the whole timeline item', async () => {
    const item = makeGitCommitItem()
    const { executeCommand, instantiation } = setup([item])
    register('git.timeline.copyCommitId', 'Copy Commit ID')
    await renderView(instantiation)

    fireEvent.contextMenu(screen.getByText('fix crash'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy Commit ID' }))

    expect(executeCommand).toHaveBeenCalledTimes(1)
    expect(executeCommand).toHaveBeenCalledWith('git.timeline.copyCommitId', item)
  })
})
