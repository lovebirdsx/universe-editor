import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  ICommandService,
  IEditorService,
  IFileService,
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
} from '@universe-editor/platform'
import { ChangesReviewEditorInput } from '../../../services/editor/ChangesReviewEditorInput.js'
import {
  ISessionChangeTrackerService,
  type SessionFileChange,
} from '../../../services/acp/session/sessionChangeTracker.js'
import { ServicesContext } from '../../useService.js'
import { ChangesReviewEditor } from '../ChangesReviewEditor.js'
import { _resetChangesReviewViewStateForTests } from '../changesReviewViewState.js'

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

describe('ChangesReviewEditor — session', () => {
  it('renders one block per changed file with +/- stats', async () => {
    const { container } = setup([
      change('X:/ws/a.ts', 'one\ntwo\nthree\nfour\nfive\n', 'one\ntwo\nTHREE\nfour\nfive\n'),
    ])

    expect(await screen.findByText('a.ts')).toBeTruthy()
    await waitFor(() => expect(screen.getAllByText('+1').length).toBeGreaterThan(0))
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

function setupCommit(files: readonly CommitTestFile[]) {
  const executeCommand = vi.fn((command: string, args: unknown) => {
    if (command === 'git-graph.getFileDiffContent') {
      const entry = args as { path: string }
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
    await waitFor(() => expect(screen.getAllByText('+1').length).toBe(2))
  })

  it('opens the single-file diff through the payload command', async () => {
    const { executeCommand } = setupCommit([
      { path: 'src/a.ts', status: 'M', original: 'old\n', modified: 'new\n' },
    ])

    fireEvent.click(await screen.findByTestId('changes-review-open-diff'))
    expect(executeCommand).toHaveBeenCalledWith('git-graph.openFileDiff', { path: 'src/a.ts' })
  })
})
