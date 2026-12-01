/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  openSwarmFileDiff — the shared entry both the review detail editor and the
 *  Swarm Changes sidebar open diffs through. Guards the two semantics that must
 *  never drift between them: immutable-both-sides tab reuse, and preview/pin
 *  open options.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { NullLogger, observableValue, type IEditorInput } from '@universe-editor/platform'
import type {
  SwarmReviewDetailDto,
  SwarmReviewFileDto,
  SwarmVersionDto,
} from '@universe-editor/extensions-common'
import { swarmDiffEditorId } from '../../editor/SwarmDiffEditorInput.js'
import {
  comparisonFromVersions,
  latestSwarmComparison,
  latestSwarmSnapshot,
  openSwarmFileDiff,
  planSwarmComparisonFiles,
  snapshotFromVersion,
  type OpenSwarmFileDiffRequest,
  type SwarmComparison,
} from '../openSwarmFileDiff.js'

const FILE: SwarmReviewFileDto = {
  status: 'M',
  path: 'src/editor/a.ts',
  depotFile: '//depot/branch_x/src/editor/a.ts',
  baseRevision: '3',
  localPath: 'X:/p4ws/main/src/editor/a.ts',
}

/** The Swarm Changes view's comparison: latest archive shelf vs the depot base —
 *  both sides immutable, which is what unlocks the tab-reuse fast path. */
const REQUEST: OpenSwarmFileDiffRequest = {
  reviewId: '1001',
  file: FILE,
  comparison: {
    rightChange: '2999',
    rightRev: 2,
    leftChange: null,
    leftVersion: 0,
    rightImmutable: true,
    leftImmutable: false,
  },
}

function createDeps(
  openEditors: readonly IEditorInput[] = [],
  content: { content: string; error?: string } = { content: 'text' },
) {
  const executeCommand = vi.fn(async () => content)
  const openEditor = vi.fn()
  const createInstance = vi.fn(() => ({ id: 'created' }) as unknown as IEditorInput)
  return {
    executeCommand,
    openEditor,
    createInstance,
    deps: {
      commands: { _serviceBrand: undefined, executeCommand } as never,
      editorService: {
        _serviceBrand: undefined,
        openEditor,
        openEditors: observableValue<readonly IEditorInput[]>('test.openEditors', openEditors),
      } as never,
      inst: { _serviceBrand: undefined, createInstance } as never,
      logger: new NullLogger(),
      notifications: { _serviceBrand: undefined, notify: vi.fn() } as never,
      onError: vi.fn(),
      targets: {} as never,
    },
  }
}

describe('openSwarmFileDiff', () => {
  it('reuses an open tab without re-fetching when both sides are immutable', async () => {
    const id = swarmDiffEditorId({
      reviewId: '1001',
      depotFile: FILE.depotFile,
      displayPath: FILE.path,
      localPath: FILE.localPath,
      leftVersion: 0,
      rightVersion: 2,
      leftChange: null,
      rightChange: '2999',
    })
    const existing = { id } as unknown as IEditorInput
    const { executeCommand, openEditor, createInstance, deps } = createDeps([existing])

    await openSwarmFileDiff(REQUEST, deps)

    expect(openEditor).toHaveBeenCalledWith(existing, { pinned: true })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(createInstance).not.toHaveBeenCalled()
  })

  it('fetches and opens a fresh diff in the target window instead of reusing the tab', async () => {
    const id = swarmDiffEditorId({
      reviewId: '1001',
      depotFile: FILE.depotFile,
      displayPath: FILE.path,
      localPath: FILE.localPath,
      leftVersion: 0,
      rightVersion: 2,
      leftChange: null,
      rightChange: '2999',
    })
    const existing = { id } as unknown as IEditorInput
    const { openEditor, createInstance, deps } = createDeps([existing])
    const openEditorInNewWindow = vi.fn(
      async (editor: IEditorInput) =>
        ({
          ok: true,
          window: { part: { activeGroup: {} } },
          editor,
        }) as never,
    )
    deps.targets = {
      groups: {},
      aux: { openEditorInNewWindow },
      inst: deps.inst,
      uriIdentity: {},
    } as never

    await openSwarmFileDiff({ ...REQUEST, openTarget: 'newWindow' }, deps)

    expect(openEditorInNewWindow).toHaveBeenCalledTimes(1)
    expect(createInstance).toHaveBeenCalledTimes(1)
    expect(openEditor).not.toHaveBeenCalled()
  })

  it('opens the reused tab into the preview slot without stealing focus', async () => {
    const id = swarmDiffEditorId({
      reviewId: '1001',
      depotFile: FILE.depotFile,
      displayPath: FILE.path,
      localPath: FILE.localPath,
      leftVersion: 0,
      rightVersion: 2,
      leftChange: null,
      rightChange: '2999',
    })
    const existing = { id } as unknown as IEditorInput
    const { openEditor, deps } = createDeps([existing])

    await openSwarmFileDiff({ ...REQUEST, preview: true }, deps)

    expect(openEditor).toHaveBeenCalledWith(existing, { pinned: false, preserveFocus: true })
  })

  it('fetches both sides and honors the preview flag on a fresh diff', async () => {
    const { executeCommand, openEditor, createInstance, deps } = createDeps()

    await openSwarmFileDiff({ ...REQUEST, preview: true }, deps)

    // Left is the depot base (`#3`), right the immutable archive shelf.
    expect(executeCommand.mock.calls.map((c) => (c as unknown as [string, unknown])[1])).toEqual([
      { depotFile: FILE.depotFile, revision: '#3' },
      { depotFile: FILE.depotFile, revision: '@=2999', immutable: true },
    ])
    expect(createInstance).toHaveBeenCalled()
    expect(openEditor.mock.calls[0]?.[1]).toEqual({ pinned: false, preserveFocus: true })
  })

  it('surfaces a fetch failure through onError instead of opening an empty diff', async () => {
    const { openEditor, deps } = createDeps([], { content: '', error: 'p4 print failed' })

    await openSwarmFileDiff(REQUEST, deps)

    expect(deps.onError).toHaveBeenCalledWith('p4 print failed')
    expect(openEditor).not.toHaveBeenCalled()
  })

  it('opens an added text file as a one-pane snapshot without fetching the left side', async () => {
    const addedFile: SwarmReviewFileDto = {
      status: 'A',
      path: 'src/editor/new.ts',
      depotFile: '//depot/branch_x/src/editor/new.ts',
      baseRevision: null,
      localPath: null,
    }
    const { executeCommand, openEditor, createInstance, deps } = createDeps([], {
      content: 'export const n = 1\n',
    })

    await openSwarmFileDiff({ ...REQUEST, file: addedFile }, deps)

    const calls = executeCommand.mock.calls as unknown as Array<[string, unknown]>
    expect(calls.map((c) => c[0])).toEqual([
      'perforce.swarm.getFileContent',
      '_workbench.openTextSnapshot',
    ])
    expect(calls[0]?.[1]).toEqual({
      depotFile: addedFile.depotFile,
      revision: '@=2999',
      immutable: true,
    })
    expect(calls[1]?.[1]).toMatchObject({
      content: 'export const n = 1\n',
      fileName: addedFile.path,
      pinned: true,
      preserveFocus: false,
    })
    expect(createInstance).not.toHaveBeenCalled()
    expect(openEditor).not.toHaveBeenCalled()
  })

  it('surfaces a failed fetch for an added file instead of opening an empty snapshot', async () => {
    const addedFile: SwarmReviewFileDto = {
      status: 'A',
      path: 'src/editor/new.ts',
      depotFile: '//depot/branch_x/src/editor/new.ts',
      baseRevision: null,
      localPath: null,
    }
    const { deps } = createDeps([], { content: '', error: 'p4 print failed' })

    await openSwarmFileDiff({ ...REQUEST, file: addedFile }, deps)

    expect(deps.onError).toHaveBeenCalledWith('p4 print failed')
  })

  it('keeps an added spreadsheet on the webview-diff route', async () => {
    const addedSheet: SwarmReviewFileDto = {
      status: 'A',
      path: 'src/editor/new.xlsx',
      depotFile: '//depot/branch_x/src/editor/new.xlsx',
      baseRevision: null,
      localPath: null,
    }
    const { executeCommand, deps } = createDeps()

    await openSwarmFileDiff({ ...REQUEST, file: addedSheet }, deps)

    const calls = executeCommand.mock.calls as unknown as Array<[string, unknown]>
    // Added: no left side, so only the right bytes are probed.
    expect(calls.map((c) => c[0])).toEqual([
      'perforce.swarm.getFileContentBytes',
      '_workbench.openWebviewDiff',
    ])
    expect(calls[0]?.[1]).toEqual({
      depotFile: addedSheet.depotFile,
      revision: '@=2999',
      immutable: true,
    })
  })
})

describe('swarm snapshot & comparison planning', () => {
  const detail = (versions: SwarmVersionDto[]): SwarmReviewDetailDto => ({
    id: '42',
    state: 'needsReview',
    stateLabel: 'Needs Review',
    author: 'dev',
    description: '',
    updated: 0,
    versions,
    participants: [],
    transitions: [],
    commentCount: 0,
    openTaskCount: 0,
    testStatus: 'none',
  })
  const sf = (path: string, status: string, baseRevision: string | null): SwarmReviewFileDto => ({
    status,
    path,
    depotFile: `//depot/${path}`,
    localPath: null,
    baseRevision,
  })
  const comp = (leftChange: string | null): SwarmComparison => ({
    rightChange: '200',
    rightRev: 2,
    rightImmutable: false,
    leftChange,
    leftVersion: leftChange === null ? 0 : 1,
    leftImmutable: false,
  })

  it('derives snapshots and version comparisons preferring immutable archive shelves', () => {
    const versions: SwarmVersionDto[] = [
      { version: 1, change: '100', archiveChange: '101', pending: false, time: 0 },
      { version: 2, change: '200', pending: true, time: 0 },
    ]
    expect(latestSwarmSnapshot(null)).toBeNull()
    expect(latestSwarmSnapshot(detail([]))).toBeNull()
    expect(snapshotFromVersion(versions[0])).toEqual({ change: '101', rev: 1, immutable: true })
    expect(snapshotFromVersion(versions[1])).toEqual({ change: '200', rev: 2, immutable: false })

    const latest = latestSwarmSnapshot(detail(versions))!
    expect(comparisonFromVersions(versions, 1, null)).toEqual(latestSwarmComparison(latest))
    expect(comparisonFromVersions(versions, 1, 0)).toEqual({
      rightChange: '200',
      rightRev: 2,
      rightImmutable: false,
      leftChange: '101',
      leftVersion: 1,
      leftImmutable: true,
    })
    expect(comparisonFromVersions(versions, 1, 9)).toEqual(
      comparisonFromVersions(versions, 1, null),
    )
    expect(comparisonFromVersions(versions, 9, null)).toBeNull()
  })

  it('merges left/right version file lists across add, modify, delete, and restore', () => {
    expect(
      planSwarmComparisonFiles(null, [sf('a.ts', 'M', '3')], comp(null))[0]?.sides,
    ).toMatchObject({
      originalRevision: '#3',
      modifiedRevision: '@=200',
    })
    const planned = planSwarmComparisonFiles(
      [
        sf('leftOnly.ts', 'M', '3'),
        sf('bothAdd.ts', 'A', null),
        sf('bothDel.ts', 'D', '1'),
        sf('restored.ts', 'D', '2'),
      ],
      [sf('bothAdd.ts', 'A', null), sf('rightAdd.ts', 'A', null), sf('bothDel.ts', 'D', '1')],
      comp('100'),
    )
    const byPath = new Map(planned.map((p) => [p.file.path, p]))
    const expected: Array<[string, string, string | null, string | null]> = [
      ['leftOnly.ts', 'M', '@=100', '#3'],
      ['bothAdd.ts', 'M', '@=100', '@=200'],
      ['rightAdd.ts', 'A', null, '@=200'],
      ['restored.ts', 'A', null, '#2'],
    ]
    for (const [path, status, originalRevision, modifiedRevision] of expected) {
      expect(byPath.get(path)).toMatchObject({
        file: { status },
        sides: { originalRevision, modifiedRevision },
      })
    }
    expect(byPath.has('bothDel.ts')).toBe(false)
  })
})
