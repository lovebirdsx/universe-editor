import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  ICommandService,
  IEditorGroupsService,
  IEditorService,
  IFileService,
  ILoggerService,
  INotificationService,
  IUriIdentityService,
  InstantiationService,
  ServiceCollection,
  URI,
  UriIdentityService,
  observableValue,
  type ICommandService as ICommandServiceType,
  type IEditorService as IEditorServiceType,
  type IOpenEditorServiceOptions,
  type IFileService as IFileServiceType,
  type IEditorInput,
  type IEditorGroupsService as IEditorGroupsServiceType,
  type ILoggerService as ILoggerServiceType,
  type INotificationService as INotificationServiceType,
} from '@universe-editor/platform'
import {
  ChangesReviewEditorInput,
  type ChangesReviewTarget,
} from '../../../services/editor/ChangesReviewEditorInput.js'
import { IAuxiliaryEditorWindowService } from '../../../services/windows/auxiliaryEditorWindowService.js'
import {
  ISessionChangeTrackerService,
  type SessionFileChange,
} from '../../../services/acp/session/sessionChangeTracker.js'
import { ServicesContext } from '../../useService.js'
import { ChangesReviewEditor } from '../ChangesReviewEditor.js'
import { _resetChangesReviewViewStateForTests } from '../changesReviewViewState.js'

vi.mock('../../../services/swarm/swarmCommandReady.js', () => ({
  waitForCommand: () => Promise.resolve(true),
}))

vi.mock('../../editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: {
    ensureInitialized: () =>
      Promise.resolve({
        editor: {
          // Matches monaco's colorizer: one <br/> after every line, including the last.
          colorize: (code: string) =>
            Promise.resolve(
              `${code
                .split('\n')
                .map(
                  (line) =>
                    `<span class="mtk1">${line.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))}</span>`,
                )
                .join('<br/>')}<br/>`,
            ),
        },
      }),
  },
}))

vi.mock('../../editor/monaco/languageId.js', () => ({
  resolveLanguageId: () => 'typescript',
}))

function change(path: string, baseline: string, current: string): SessionFileChange {
  return {
    uri: URI.file(path),
    path,
    baseline,
    current,
    status: 'modified',
    origin: 'agent',
    baselineSource: 'reported',
    hasTexts: true,
    batchCount: 1,
  }
}

function setup(changes: readonly SessionFileChange[]) {
  const opened: Array<{ input: IEditorInput; options: IOpenEditorServiceOptions | undefined }> = []
  const changesObs = observableValue<readonly SessionFileChange[]>('test.changes', changes)
  const services = new ServiceCollection()
  services.set(IEditorService, {
    _serviceBrand: undefined,
    openEditor(input: IEditorInput, options?: IOpenEditorServiceOptions) {
      opened.push({ input, options })
      return Promise.resolve(undefined)
    },
  } as unknown as IEditorServiceType)
  services.set(IFileService, { _serviceBrand: undefined } as unknown as IFileServiceType)
  services.set(ICommandService, { _serviceBrand: undefined } as unknown as ICommandServiceType)
  services.set(IUriIdentityService, new UriIdentityService('linux'))
  services.set(ISessionChangeTrackerService, {
    _serviceBrand: undefined,
    changesFor: () => changesObs,
  } as unknown as ISessionChangeTrackerService)
  const inst = new InstantiationService(services)
  const input = new ChangesReviewEditorInput({ kind: 'session', sessionId: 's1' })
  const result = render(
    <ServicesContext.Provider value={inst}>
      <ChangesReviewEditor input={input} />
    </ServicesContext.Provider>,
  )
  return { ...result, opened, changesObs }
}

afterEach(() => {
  cleanup()
  _resetChangesReviewViewStateForTests()
})

/** Scope assertions to one file's block so a stat can't be satisfied by a sibling. */
function fileBlock(name: string): HTMLElement {
  const block = screen.getByText(name).closest('section')
  if (!block) throw new Error(`no review block rendered for ${name}`)
  return block as HTMLElement
}

function blockStatus(name: string): string | null | undefined {
  return fileBlock(name).querySelector('[data-status]')?.getAttribute('data-status')
}

describe('ChangesReviewEditor — session', () => {
  it('renders one block per changed file with +/- stats', async () => {
    const { container } = setup([
      change('X:/ws/a.ts', 'one\ntwo\nthree\nfour\nfive\n', 'one\ntwo\nTHREE\nfour\nfive\n'),
    ])

    expect(await screen.findByText('a.ts')).toBeTruthy()
    await waitFor(() => expect(within(fileBlock('a.ts')).getByText('+1')).toBeTruthy())
    expect(within(fileBlock('a.ts')).getByText('−1')).toBeTruthy()
    expect(screen.getAllByTestId('changes-review-file')).toHaveLength(1)
    // Colorized lines carry Monaco's token class.
    await waitFor(() => expect(container.querySelector('.mtk1')).toBeTruthy())
    expect(container.innerHTML).toContain('mtk1')
  })

  it('folds unchanged regions and expands a gap on click', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const edited = [...lines]
    edited[14] = 'changed'
    setup([change('X:/ws/a.ts', `${lines.join('\n')}\n`, `${edited.join('\n')}\n`)])

    const gap = (await screen.findAllByTestId('changes-review-gap'))[0]
    expect(gap).toBeTruthy()
    expect(screen.queryByText('line 1')).toBeNull()
    fireEvent.click(gap as HTMLElement)
    await waitFor(() => expect(screen.getByText('line 1')).toBeTruthy())
  })

  it('opens the single-file diff from a file header', async () => {
    const { opened } = setup([change('X:/ws/a.ts', 'old\n', 'new\n')])
    const button = await screen.findByTestId('changes-review-open-diff')
    fireEvent.click(button)
    await waitFor(() => expect(opened).toHaveLength(1))
    expect(opened[0]?.input.type).toBe('diff')
  })

  it('expands every unchanged region from the header toggle', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const edited = [...lines]
    edited[14] = 'changed'
    setup([change('X:/ws/a.ts', `${lines.join('\n')}\n`, `${edited.join('\n')}\n`)])

    await screen.findAllByTestId('changes-review-gap')
    fireEvent.click(screen.getByTestId('changes-review-expand-all'))

    await waitFor(() => expect(screen.queryByTestId('changes-review-gap')).toBeNull())
    expect(screen.getByText('line 1')).toBeTruthy()
  })

  it('collapses every file section from the header toggle', async () => {
    setup([change('X:/ws/a.ts', 'old\n', 'new\n')])

    await screen.findByTestId('changes-review-file')
    fireEvent.click(screen.getByTestId('changes-review-toggle-files'))

    await waitFor(() => expect(screen.queryByText('new')).toBeNull())
    expect(screen.getByTestId('changes-review-toggle-files').getAttribute('aria-pressed')).toBe(
      'true',
    )
  })

  it('restores fold state after switching tabs away and back', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const edited = [...lines]
    edited[14] = 'changed'
    const changes = [change('X:/ws/a.ts', `${lines.join('\n')}\n`, `${edited.join('\n')}\n`)]

    const first = setup(changes)
    await screen.findAllByTestId('changes-review-gap')
    fireEvent.click(screen.getByTestId('changes-review-expand-all'))
    await waitFor(() => expect(screen.queryByTestId('changes-review-gap')).toBeNull())
    first.unmount()

    setup(changes)
    await screen.findByTestId('changes-review-file')
    // The snapshot survived the remount: regions stay expanded.
    await waitFor(() => expect(screen.getByText('line 1')).toBeTruthy())
    expect(screen.queryByTestId('changes-review-gap')).toBeNull()
  })

  it('shows the empty state when the session has no changes', async () => {
    setup([])
    expect(await screen.findByTestId('changes-review-empty')).toBeTruthy()
  })
})

interface CommitTestFile {
  readonly path: string
  readonly status: string
  readonly original: string
  readonly modified: string
}

interface CommitDiffContent {
  readonly original: string
  readonly modified: string
}

function setupCommit(
  files: readonly CommitTestFile[],
  fetchContent?: (path: string) => Promise<CommitDiffContent | undefined>,
) {
  const executeCommand = vi.fn((command: string, args: unknown) => {
    if (command === 'git-graph.getFileDiffContent') {
      const entry = args as { path: string }
      if (fetchContent) return fetchContent(entry.path)
      const file = files.find((candidate) => candidate.path === entry.path)
      return Promise.resolve(
        file ? { original: file.original, modified: file.modified } : undefined,
      )
    }
    return Promise.resolve(undefined)
  })
  const services = new ServiceCollection()
  services.set(IEditorService, {
    _serviceBrand: undefined,
    openEditor: () => Promise.resolve(undefined),
  } as unknown as IEditorServiceType)
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand,
  } as unknown as ICommandServiceType)
  services.set(IUriIdentityService, new UriIdentityService('linux'))
  const inst = new InstantiationService(services)
  const input = new ChangesReviewEditorInput({
    kind: 'commit',
    payload: {
      providerId: 'git',
      title: 'a1b2c3d fix crash',
      commitRef: 'a1b2c3d',
      openExternalCommand: 'git-graph.openFileDiff',
      files: files.map((file) => ({
        path: file.path,
        oldPath: null,
        status: file.status,
        resourcePath: `X:/repo/${file.path}`,
        args: { path: file.path },
      })),
    },
  })
  const result = render(
    <ServicesContext.Provider value={inst}>
      <ChangesReviewEditor input={input} />
    </ServicesContext.Provider>,
  )
  return { ...result, executeCommand }
}

describe('ChangesReviewEditor — commit', () => {
  it('renders every changed file with both revision texts', async () => {
    setupCommit([
      { path: 'src/a.ts', status: 'M', original: 'old\n', modified: 'new\n' },
      { path: 'src/b.ts', status: 'A', original: '', modified: 'added\n' },
    ])

    expect(await screen.findByText('a.ts')).toBeTruthy()
    expect(screen.getByText('b.ts')).toBeTruthy()
    expect(screen.getAllByTestId('changes-review-file')).toHaveLength(2)
    await waitFor(() => expect(within(fileBlock('a.ts')).getByText('+1')).toBeTruthy())
    expect(within(fileBlock('a.ts')).getByText('−1')).toBeTruthy()
    // An added file has no left side: +1 with zero deletions.
    await waitFor(() => expect(within(fileBlock('b.ts')).getByText('+1')).toBeTruthy())
    expect(within(fileBlock('b.ts')).getByText('−0')).toBeTruthy()
  })

  it('opens the single-file diff through the payload command', async () => {
    const { executeCommand } = setupCommit([
      { path: 'src/a.ts', status: 'M', original: 'old\n', modified: 'new\n' },
    ])

    fireEvent.click(await screen.findByTestId('changes-review-open-diff'))
    expect(executeCommand).toHaveBeenCalledWith('git-graph.openFileDiff', { path: 'src/a.ts' })
  })

  it('publishes a fast file while a slow one is still loading', async () => {
    let releaseSlow!: (content: CommitDiffContent) => void
    const slow = new Promise<CommitDiffContent>((resolve) => {
      releaseSlow = resolve
    })
    setupCommit(
      [
        { path: 'src/slow.ts', status: 'M', original: 'old\n', modified: 'new\n' },
        { path: 'src/fast.ts', status: 'M', original: 'old\n', modified: 'fast new\n' },
      ],
      (path) =>
        path === 'src/slow.ts'
          ? slow
          : Promise.resolve({ original: 'old\n', modified: 'fast new\n' }),
    )

    // The fast file's diff lands without waiting for the slow read.
    await waitFor(() => expect(within(fileBlock('fast.ts')).getByText('+1')).toBeTruthy())
    expect(within(fileBlock('slow.ts')).getByText('Computing diff…')).toBeTruthy()
    expect(within(fileBlock('slow.ts')).queryByText('+1')).toBeNull()

    releaseSlow({ original: 'old\n', modified: 'new\n' })
    await waitFor(() => expect(within(fileBlock('slow.ts')).getByText('+1')).toBeTruthy())
  })

  it('does not start queued reads after the tab unmounts', async () => {
    const files = Array.from({ length: 6 }, (_, i) => ({
      path: `src/f${i}.ts`,
      status: 'M',
      original: 'old\n',
      modified: 'new\n',
    }))
    const release: Array<() => void> = []
    const { executeCommand, unmount } = setupCommit(
      files,
      () =>
        new Promise<CommitDiffContent>((resolve) => {
          release.push(() => resolve({ original: 'old\n', modified: 'new\n' }))
        }),
    )
    const contentCalls = () =>
      executeCommand.mock.calls.filter(([command]) => command === 'git-graph.getFileDiffContent')

    // The limiter admits four reads; the remaining two stay queued.
    await waitFor(() => expect(contentCalls()).toHaveLength(4))
    unmount()
    for (const done of release) done()
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(contentCalls()).toHaveLength(4)
  })
})

type SwarmComparison = NonNullable<Extract<ChangesReviewTarget, { kind: 'swarm' }>['comparison']>

const SWARM_COMPARISON: SwarmComparison = {
  rightChange: '900',
  rightRev: 3,
  rightImmutable: false,
  leftChange: null,
  leftVersion: 0,
  leftImmutable: false,
}

const SWARM_DETAIL = {
  id: '42',
  state: 'needsReview',
  stateLabel: 'Needs Review',
  author: 'dev',
  description: '',
  updated: 0,
  versions: [{ version: 3, change: '900', pending: true, time: 0 }],
  participants: [],
  transitions: [],
  commentCount: 0,
  openTaskCount: 0,
  testStatus: 'none',
}

function setupSwarm(
  comparison: SwarmComparison | null = SWARM_COMPARISON,
  fixture?: {
    readonly describe?: Record<string, readonly unknown[]>
    readonly contents?: Record<string, string>
  },
) {
  const files = [
    {
      status: 'M',
      path: 'src/a.ts',
      depotFile: '//depot/src/a.ts',
      localPath: null,
      baseRevision: '1',
    },
    {
      status: 'A',
      path: 'src/b.ts',
      depotFile: '//depot/src/b.ts',
      localPath: null,
      baseRevision: null,
    },
  ]
  const contents: Record<string, string> = fixture?.contents ?? {
    '#1': 'old\n',
    '@=900': 'new\n',
  }
  const executeCommand = vi.fn((command: string, args: unknown) => {
    if (command === 'perforce.swarm.getReview') return Promise.resolve(SWARM_DETAIL)
    if (command === 'perforce.swarm.describeVersion') {
      const change = (args as { change: string }).change
      return Promise.resolve(fixture?.describe?.[change] ?? files)
    }
    if (command === 'perforce.swarm.getFileContent') {
      const request = args as { revision: string }
      return Promise.resolve({ content: contents[request.revision] ?? '' })
    }
    return Promise.resolve(undefined)
  })

  const services = new ServiceCollection()
  const opened: IEditorInput[] = []
  services.set(IEditorService, {
    _serviceBrand: undefined,
    openEditor: (input: IEditorInput) => {
      opened.push(input)
      return Promise.resolve(undefined)
    },
  } as unknown as IEditorServiceType)
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand,
  } as unknown as ICommandServiceType)
  services.set(IUriIdentityService, new UriIdentityService('linux'))
  services.set(IEditorGroupsService, {
    _serviceBrand: undefined,
  } as unknown as IEditorGroupsServiceType)
  services.set(ILoggerService, {
    _serviceBrand: undefined,
    createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
  } as unknown as ILoggerServiceType)
  services.set(INotificationService, {
    _serviceBrand: undefined,
    notify() {},
  } as unknown as INotificationServiceType)
  services.set(IAuxiliaryEditorWindowService, {
    _serviceBrand: undefined,
  } as unknown as IAuxiliaryEditorWindowService)

  const inst = new InstantiationService(services)
  const input = new ChangesReviewEditorInput({
    kind: 'swarm',
    reviewId: '42',
    comparison,
  })
  const result = render(
    <ServicesContext.Provider value={inst}>
      <ChangesReviewEditor input={input} />
    </ServicesContext.Provider>,
  )
  return { ...result, executeCommand, opened, contents }
}

describe('ChangesReviewEditor — swarm', () => {
  it('renders the review files with both printed revisions', async () => {
    const { executeCommand } = setupSwarm()

    expect(await screen.findByText('a.ts')).toBeTruthy()
    expect(screen.getByText('b.ts')).toBeTruthy()
    expect(screen.getAllByTestId('changes-review-file')).toHaveLength(2)
    await waitFor(() => expect(within(fileBlock('a.ts')).getByText('+1')).toBeTruthy())
    expect(within(fileBlock('a.ts')).getByText('−1')).toBeTruthy()
    await waitFor(() => expect(within(fileBlock('b.ts')).getByText('+1')).toBeTruthy())
    expect(within(fileBlock('b.ts')).getByText('−0')).toBeTruthy()
    // Modified file prints `#1` (base rev) on the left and `@=900` on the right.
    expect(executeCommand).toHaveBeenCalledWith(
      'perforce.swarm.getFileContent',
      expect.objectContaining({ depotFile: '//depot/src/a.ts', revision: '#1' }),
    )
    expect(executeCommand).toHaveBeenCalledWith(
      'perforce.swarm.getFileContent',
      expect.objectContaining({ depotFile: '//depot/src/a.ts', revision: '@=900' }),
    )
  })

  it('re-diffs when a refresh prints different content', async () => {
    const { contents } = setupSwarm()
    expect((await screen.findAllByText('new')).length).toBeGreaterThan(0)

    contents['@=900'] = 'brand new\n'
    fireEvent.click(screen.getByTestId('changes-review-refresh'))

    expect((await screen.findAllByText('brand new')).length).toBeGreaterThan(0)
    await waitFor(() => expect(screen.queryByText('new')).toBeNull())
  })

  it('opens the single-file diff through the shared Swarm opener', async () => {
    const { opened } = setupSwarm()

    fireEvent.click((await screen.findAllByTestId('changes-review-open-diff'))[0] as HTMLElement)

    await waitFor(() => expect(opened).toHaveLength(1))
    expect(opened[0]?.type).toBe('swarmDiff')
  })

  it('resolves the latest version against the depot base when no comparison is pinned', async () => {
    const { executeCommand } = setupSwarm(null)

    expect(await screen.findByText('a.ts')).toBeTruthy()
    expect(executeCommand).toHaveBeenCalledWith(
      'perforce.swarm.getReview',
      { reviewId: '42' },
      true,
    )
    expect(executeCommand).toHaveBeenCalledWith('perforce.swarm.describeVersion', { change: '900' })
  })

  it('forces a detail refresh so a re-shelved latest version is picked up', async () => {
    const { executeCommand } = setupSwarm(null)
    await screen.findByText('a.ts')

    fireEvent.click(screen.getByTestId('changes-review-refresh'))

    await waitFor(() =>
      expect(executeCommand).toHaveBeenCalledWith(
        'perforce.swarm.getReview',
        { reviewId: '42', force: true },
        true,
      ),
    )
  })

  it('lists a file only the left version touched when comparing two versions', async () => {
    const { executeCommand } = setupSwarm(
      { ...SWARM_COMPARISON, leftChange: '800', leftVersion: 2 },
      {
        describe: {
          // v2 touched a.ts, v3 only b.ts: both differ between the two trees.
          '800': [
            {
              status: 'M',
              path: 'src/a.ts',
              depotFile: '//depot/src/a.ts',
              localPath: null,
              baseRevision: '1',
            },
          ],
          '900': [
            {
              status: 'M',
              path: 'src/b.ts',
              depotFile: '//depot/src/b.ts',
              localPath: null,
              baseRevision: '1',
            },
          ],
        },
        contents: { '@=800': 'left a\n', '#1': 'base\n', '@=900': 'right b\n' },
      },
    )

    await waitFor(() => expect(within(fileBlock('a.ts')).getByText('+1')).toBeTruthy())
    expect(blockStatus('a.ts')).toBe('M')
    expect(blockStatus('b.ts')).toBe('M')
    // a.ts: left side is the v2 shelf, right side falls back to the depot base.
    expect(executeCommand).toHaveBeenCalledWith(
      'perforce.swarm.getFileContent',
      expect.objectContaining({ depotFile: '//depot/src/a.ts', revision: '@=800' }),
    )
    expect(executeCommand).toHaveBeenCalledWith(
      'perforce.swarm.getFileContent',
      expect.objectContaining({ depotFile: '//depot/src/a.ts', revision: '#1' }),
    )
    expect(executeCommand).toHaveBeenCalledWith('perforce.swarm.describeVersion', {
      change: '800',
    })
    expect(executeCommand).toHaveBeenCalledWith('perforce.swarm.describeVersion', {
      change: '900',
    })
  })
})
