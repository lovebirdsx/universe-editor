import { useLayoutEffect, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  CommandsRegistry,
  Event,
  ICommandService,
  IEditorResolverService,
  IEditorService,
  IFileService,
  IUriIdentityService,
  IWorkspaceService,
  InstantiationService,
  ServiceCollection,
  URI,
  UriIdentityService,
  observableValue,
  type IDisposable,
  type IEditorGroup,
  type IEditorInput,
} from '@universe-editor/platform'
import {
  MAX_REVIEW_CONTENT_BYTES,
  SwarmCommands,
  type ShowCommitChangesPayload,
  type SwarmReviewFileDto,
} from '@universe-editor/extensions-common'
import {
  ChangesReviewEditorInput,
  ChangesReviewViewRegistry,
  type ChangesReviewTarget,
} from '../../../services/editor/ChangesReviewEditorInput.js'
import {
  _resetReviewSnapshotsForTests,
  _resetReviewViewStateForTests,
} from '../../../services/changesReview/changesReviewModel.js'
import { DiffEditorInput } from '../../../services/editor/DiffEditorInput.js'
import {
  ISessionChangeTrackerService,
  type SessionFileChange,
} from '../../../services/acp/session/sessionChangeTracker.js'
import { IScmService, ScmService } from '../../../services/extensions/ScmService.js'
import { ServicesContext } from '../../useService.js'
import { EditorGroupContext } from '../../editor/EditorGroupContext.js'
import { ChangesReviewEditor } from '../ChangesReviewEditor.js'

const colorizeSpy = vi.fn((code: string) =>
  Promise.resolve(
    `${code
      .split('\n')
      .map((line) => `<span>${line}</span>`)
      .join('<br/>')}<br/>`,
  ),
)

vi.mock('../../editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: { ensureInitialized: () => Promise.resolve({ editor: { colorize: colorizeSpy } }) },
}))

// Resolve waitForCommand synchronously so missing-command retry is observable without a timer.
vi.mock('@universe-editor/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@universe-editor/platform')>()
  return {
    ...actual,
    waitForCommand: (id: string) =>
      Promise.resolve(actual.CommandsRegistry.getCommand(id) !== undefined),
  }
})

const disposables: IDisposable[] = []

afterEach(() => {
  cleanup()
  while (disposables.length > 0) disposables.pop()?.dispose()
  _resetReviewSnapshotsForTests()
  _resetReviewViewStateForTests()
  ChangesReviewViewRegistry._resetForTests()
  colorizeSpy.mockClear()
})

function sessionChange(
  path: string,
  baseline: string,
  current: string,
  overrides?: Partial<SessionFileChange>,
): SessionFileChange {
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
    ...overrides,
  }
}

function mountReview(
  target: ChangesReviewTarget,
  opts?: {
    changes?: readonly SessionFileChange[]
    scm?: ScmService
    executeCommand?: ReturnType<typeof vi.fn>
    workspaceRoot?: string
    groupId?: number
    wrap?: (node: ReactNode) => ReactNode
  },
) {
  const opened: IEditorInput[] = []
  const resolved: URI[] = []
  const executeCommand = opts?.executeCommand ?? vi.fn(async () => undefined)
  const services = new ServiceCollection()
  services.set(IEditorService, {
    _serviceBrand: undefined,
    openEditor: (input: IEditorInput) => (opened.push(input), Promise.resolve(undefined)),
  } as never)
  services.set(IEditorResolverService, {
    _serviceBrand: undefined,
    openEditor: (uri: URI) => (resolved.push(uri), Promise.resolve(undefined)),
  } as never)
  services.set(IFileService, { _serviceBrand: undefined } as never)
  services.set(ICommandService, { _serviceBrand: undefined, executeCommand } as never)
  services.set(IUriIdentityService, new UriIdentityService('linux'))
  if (opts?.changes !== undefined) {
    const obs = observableValue('test.changes', opts.changes)
    services.set(ISessionChangeTrackerService, {
      _serviceBrand: undefined,
      changesFor: () => obs,
    } as never)
  }
  if (opts?.scm) services.set(IScmService, opts.scm)
  if (opts?.workspaceRoot) {
    services.set(IWorkspaceService, {
      _serviceBrand: undefined,
      current: { folder: URI.file(opts.workspaceRoot) },
      onDidChangeWorkspace: Event.None,
    } as never)
  }
  const input = new ChangesReviewEditorInput(target)
  const group = opts?.groupId !== undefined ? ({ id: opts.groupId } as IEditorGroup) : null
  const editor = <ChangesReviewEditor input={input} />
  const renderResult = render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <EditorGroupContext.Provider value={group}>
        {opts?.wrap ? opts.wrap(editor) : editor}
      </EditorGroupContext.Provider>
    </ServicesContext.Provider>,
  )
  return { ...renderResult, input, opened, resolved, executeCommand }
}

describe('ChangesReviewEditor', () => {
  it('renders session diffs with badges, highlight, non-text states, and single-file routing', async () => {
    const { opened, resolved } = mountReview(
      { kind: 'session', sessionId: 's1' },
      {
        workspaceRoot: '/ws',
        changes: [
          sessionChange('/ws/src/a.ts', 'const a = 1\n', 'const a = 2\n', {
            origin: 'watched',
            baselineSource: 'none',
          }),
          sessionChange('/ws/src/new.ts', '', 'export const n = 1\n', { status: 'added' }),
          sessionChange('/ws/src/bin.dat', 'ab\0cd', 'ef'),
          sessionChange('/ws/src/missing.ts', '', '', { hasTexts: false }),
        ],
      },
    )

    expect(await screen.findByText('a.ts')).toBeTruthy()
    expect(screen.getByText('inferred')).toBeTruthy()
    expect(screen.getByText('no baseline')).toBeTruthy()
    expect(screen.getByText('Binary file — no text diff.')).toBeTruthy()
    expect(screen.getByText('Contents are not available.')).toBeTruthy()
    await waitFor(() => expect(colorizeSpy).toHaveBeenCalled())

    const buttons = screen.getAllByTestId('changes-review-open-diff') as HTMLButtonElement[]
    expect(buttons[3]?.disabled).toBe(true)
    fireEvent.click(buttons[0]!)
    expect(opened[0]).toBeInstanceOf(DiffEditorInput)
    fireEvent.click(buttons[1]!)
    expect(resolved[0]?.path).toBe('/ws/src/new.ts')
  })

  it('expands gaps toward changes, toggles collapse, and navigates hunks', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `L${i + 1}`)
    const edited = [...lines]
    edited[19] = 'L20-edited'

    const { input } = mountReview(
      { kind: 'session', sessionId: 'nav' },
      {
        groupId: 7,
        changes: [
          sessionChange('/ws/one.ts', lines.join('\n'), edited.join('\n')),
          sessionChange('/ws/two.ts', 'old\n', 'new\n'),
        ],
      },
    )

    expect(await screen.findByText('one.ts')).toBeTruthy()
    // A leading gap expands its tail next to the hunk; a trailing gap expands its head.
    const partials = screen.getAllByTestId('changes-review-gap-partial')
    expect(partials[0]?.textContent).toContain('Expand 10 lines from the start')
    expect(partials[1]?.textContent).toContain('Expand 10 lines to the end')
    fireEvent.click(partials[0]!)
    expect(screen.getByText('L16')).toBeTruthy()
    expect(screen.queryByText('L1')).toBeNull()
    fireEvent.click(partials[1]!)
    expect(screen.getByText('L24')).toBeTruthy()
    fireEvent.click(screen.getByTestId('changes-review-expand-all'))
    expect(screen.getByText('L1')).toBeTruthy()

    // Collapse all files, then navigate via the registry: the target file re-expands and marks the hunk.
    fireEvent.click(screen.getByTestId('changes-review-toggle-files'))
    expect(screen.queryByText('L20-edited')).toBeNull()
    act(() => {
      expect(ChangesReviewViewRegistry.navigate(input.id, 'next', 7)).toBe(true)
    })
    expect(screen.getByText('L20-edited')).toBeTruthy()
    expect(document.querySelector('[data-hunk-active="true"]')).toBeTruthy()
  })

  it('matches SCM strictly by rootUri, renders renames/shelved files, refreshes, and replays cache', async () => {
    disposables.push(
      CommandsRegistry.registerCommand('git.getChangeContent', () => null),
      CommandsRegistry.registerCommand('git.refresh', () => null),
    )
    const scm = new ScmService()
    await scm.$registerSourceControl(1, 'git', 'Git A', 'X:/repo-a')
    await scm.$registerGroup(1, 10, 'workingTree', 'Changes')
    await scm.$updateGroupResourceStates(10, [
      {
        resourceUri: 'X:/repo-a/new.ts',
        contextValue: 'R',
        command: {
          title: 'Open Change',
          command: 'git.openChange',
          arguments: [{ resourceUri: 'X:/repo-a/new.ts', origPath: 'old.ts' }],
        },
      },
      {
        resourceUri: '//depot/branch_x/shelved.ts',
        contextValue: 'S',
        noHostFile: true,
        command: {
          title: 'Open Shelved',
          command: 'perforce.openShelvedFile',
          arguments: [{ action: 'add' }],
        },
      },
    ])

    let currentText = 'v1\n'
    const executeCommand = vi.fn(async (id: string) =>
      id === 'git.getChangeContent'
        ? { kind: 'text', baseline: 'base\n', current: currentText }
        : undefined,
    )
    mountReview(
      { kind: 'scm', providerId: 'git', rootUri: 'X:/repo-missing', groupId: 'workingTree' },
      { scm, executeCommand },
    )
    expect(await screen.findByTestId('changes-review-empty')).toBeTruthy()
    cleanup()

    const mounted = mountReview(
      { kind: 'scm', providerId: 'git', rootUri: 'X:/repo-a', groupId: 'workingTree' },
      { scm, executeCommand },
    )
    expect(await screen.findByText('old.ts → new.ts')).toBeTruthy()
    expect(screen.getByText('shelved.ts')).toBeTruthy()
    const [shelvedBlock, renamedBlock] = screen.getAllByTestId('changes-review-file')
    expect(within(shelvedBlock!).getByText('A').getAttribute('data-status')).toBe('A')
    expect(within(renamedBlock!).getByText('v1')).toBeTruthy()

    currentText = 'v2\n'
    fireEvent.click(screen.getByTestId('changes-review-refresh'))
    await waitFor(() => expect(screen.getAllByText('v2')).toHaveLength(2))
    expect(executeCommand).toHaveBeenCalledWith('git.refresh', {
      rootUri: 'X:/repo-a',
      fetch: false,
    })

    // Remounting the same input.id paints the cached snapshot before the background refresh settles.
    mounted.unmount()
    mountReview(
      { kind: 'scm', providerId: 'git', rootUri: 'X:/repo-a', groupId: 'workingTree' },
      { scm, executeCommand: vi.fn(() => new Promise<never>(() => {})) },
    )
    expect(screen.getAllByText('v2')).toHaveLength(2)
    expect(screen.queryByTestId('changes-review-loading')).toBeNull()
  })

  it('retries commit review until the provider command registers and opens single-file diffs', async () => {
    const payload: ShowCommitChangesPayload = {
      providerId: 'git',
      title: 'abc1234',
      commitRef: 'abc1234',
      openExternalCommand: 'git-graph.openFileDiff',
      files: [
        {
          path: 'src/a.ts',
          oldPath: null,
          status: 'M',
          resourcePath: null,
          args: { hash: 'abc1234', path: 'src/a.ts' },
        },
      ],
    }
    const executeCommand = vi.fn(async (id: string) =>
      id === 'git-graph.getFileDiffContent'
        ? { kind: 'text', baseline: 'old\n', current: 'new\n' }
        : undefined,
    )
    mountReview({ kind: 'commit', payload }, { executeCommand })
    expect(await screen.findByText('This commit is no longer available.')).toBeTruthy()

    act(() => {
      disposables.push(CommandsRegistry.registerCommand('git-graph.getFileDiffContent', () => null))
    })
    expect(await screen.findByText('a.ts')).toBeTruthy()
    fireEvent.click(screen.getByTestId('changes-review-open-diff'))
    expect(executeCommand).toHaveBeenCalledWith('git-graph.openFileDiff', {
      hash: 'abc1234',
      path: 'src/a.ts',
    })
  })

  it('merges Swarm version comparisons with maxBytes and surfaces describeVersion failures', async () => {
    for (const id of [SwarmCommands.describeVersion, SwarmCommands.getFileContent]) {
      disposables.push(CommandsRegistry.registerCommand(id, () => null))
    }
    const comparison = {
      rightChange: '200',
      rightRev: 2,
      rightImmutable: true,
      leftChange: '100',
      leftVersion: 1,
      leftImmutable: true,
    }
    const file = (path: string, status: string): SwarmReviewFileDto => ({
      status,
      path,
      depotFile: `//depot/${path}`,
      localPath: null,
      baseRevision: status === 'M' ? '3' : null,
    })
    const executeCommand = vi.fn(async (id: string, req: Record<string, unknown>) => {
      if (id === SwarmCommands.describeVersion) {
        return req['change'] === '100' ? [file('leftOnly.ts', 'M')] : [file('rightAdd.ts', 'A')]
      }
      if (id === SwarmCommands.getFileContent) {
        return { content: req['revision'] === '@=100' ? 'v1\n' : 'v2\n' }
      }
      return undefined
    })

    mountReview({ kind: 'swarm', reviewId: '42', comparison }, { executeCommand })
    expect(await screen.findByText('leftOnly.ts')).toBeTruthy()
    expect(screen.getByText('rightAdd.ts')).toBeTruthy()
    expect(executeCommand).toHaveBeenCalledWith(
      SwarmCommands.getFileContent,
      expect.objectContaining({ maxBytes: MAX_REVIEW_CONTENT_BYTES }),
    )

    cleanup()
    mountReview(
      { kind: 'swarm', reviewId: '99', comparison },
      { executeCommand: vi.fn(async () => null) },
    )
    expect(await screen.findByText('Failed to read Swarm version file list.')).toBeTruthy()
  })

  it('registers its focus controller during layout, before the parent activation pass', () => {
    const target = { kind: 'session' as const, sessionId: 'layout-focus' }
    const probe = new ChangesReviewEditorInput(target)
    let handled: boolean | null = null

    // Child layout effects run before the parent's, so a layout registration is
    // visible here; a passive registration would still be missing.
    function LayoutParent({ children }: { children: ReactNode }) {
      useLayoutEffect(() => {
        handled = ChangesReviewViewRegistry.focus(probe.id, 7)
      }, [])
      return <>{children}</>
    }

    mountReview(target, {
      groupId: 7,
      changes: [],
      wrap: (node) => <LayoutParent>{node}</LayoutParent>,
    })

    expect(handled).toBe(true)
  })
})
