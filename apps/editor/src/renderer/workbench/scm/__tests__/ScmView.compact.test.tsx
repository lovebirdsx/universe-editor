/*---------------------------------------------------------------------------------------------
 *  Compact-folder tests for the SCM tree view. Mirrors the Explorer behaviour:
 *  a chain of directories that each hold a single subdirectory (and no files) is
 *  merged into one folder node whose label shows the joined path ("a/b/c").
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  CommandsRegistry,
  Event,
  ICommandService,
  IEditorGroupsService,
  IEditorResolverService,
  IStorageService,
  InstantiationService,
  ServiceCollection,
  registerAction2,
  type IDisposable,
} from '@universe-editor/platform'
import {
  IScmService,
  ScmService,
  type IScmGroupModel,
} from '../../../services/extensions/ScmService.js'
import { OpenScmGroupReviewAction } from '../../../actions/diffActions.js'
import { ServicesContext } from '../../useService.js'
import { _resetScmTreeStateForTests } from '../scmTreeState.js'
import { scmViewState } from '../scmViewState.js'
import { ScmView, buildSnapshot, groupIconName } from '../ScmView.js'

type FolderLike = { kind: 'folder'; id: string; name: string; path: string }

function group(
  id: string,
  handle: number,
  resources: Array<{ resourceUri: string; contextValue?: string }>,
  parentId?: string,
): IScmGroupModel {
  return {
    id,
    handle,
    parentId,
    label: { get: () => id },
    tooltip: { get: () => undefined },
    hideWhenEmpty: { get: () => false },
    resources: { get: () => resources },
  } as unknown as IScmGroupModel
}

function folders(
  children: ReturnType<typeof buildSnapshot>['childrenMap'],
  id: string,
): FolderLike[] {
  return (children.get(id) ?? []).filter((n) => n.kind === 'folder') as unknown as FolderLike[]
}

const ROOT = 'D:/repo'

describe('ScmView — compact folders (tree mode)', () => {
  it('merges a single-subfolder chain into one folder node labelled "a/b/c"', () => {
    const snap = buildSnapshot(
      [group('changes', 1, [{ resourceUri: `${ROOT}/a/b/c/file.txt`, contextValue: 'M' }])],
      ROOT,
      'tree',
    )

    const top = folders(snap.childrenMap, 'group:changes')
    expect(top).toHaveLength(1)
    expect(top[0]!.name).toBe('a/b/c')
    // The node's path points at the leaf directory of the chain.
    expect(top[0]!.path).toBe('a/b/c')
    // The file hangs directly under the compact folder node.
    const files = (snap.childrenMap.get(top[0]!.id) ?? []).filter((n) => n.kind === 'file')
    expect(files).toHaveLength(1)
  })

  it('stops merging at a folder that also contains files', () => {
    const snap = buildSnapshot(
      [
        group('changes', 1, [
          { resourceUri: `${ROOT}/a/b/c/file.txt`, contextValue: 'M' },
          { resourceUri: `${ROOT}/a/x.txt`, contextValue: 'M' },
        ]),
      ],
      ROOT,
      'tree',
    )

    // `a` holds a file (x.txt) and a subfolder (b) → it must NOT be merged.
    const top = folders(snap.childrenMap, 'group:changes')
    expect(top.map((f) => f.name)).toEqual(['a'])
    // Below `a`, the `b/c` chain still compacts.
    const sub = folders(snap.childrenMap, top[0]!.id)
    expect(sub.map((f) => f.name)).toEqual(['b/c'])
  })

  it('stops merging at a folder with multiple subfolders', () => {
    const snap = buildSnapshot(
      [
        group('changes', 1, [
          { resourceUri: `${ROOT}/a/b/one.txt`, contextValue: 'M' },
          { resourceUri: `${ROOT}/a/d/two.txt`, contextValue: 'M' },
        ]),
      ],
      ROOT,
      'tree',
    )

    // `a` branches into `b` and `d` → not merged; the branches are leaf folders.
    const top = folders(snap.childrenMap, 'group:changes')
    expect(top.map((f) => f.name)).toEqual(['a'])
    const sub = folders(snap.childrenMap, top[0]!.id)
    expect(sub.map((f) => f.name).sort()).toEqual(['b', 'd'])
  })
})

describe('ScmView — root-segment case drift (tree/list labels)', () => {
  // The provider's rootUri comes from `p4 info` while a resourceUri can carry
  // the watcher-reported spelling of the opened folder — on Windows the two
  // can differ only by case. The root-prefix strip must tolerate that
  // (scmProviderPathKey-style case-insensitive compare) or the row label
  // renders as a raw absolute path.
  const ROOT_A = 'D:/repo/Main'

  it('tree mode: strips the root prefix case-insensitively, keeping suffix case', () => {
    const snap = buildSnapshot(
      [group('changes', 1, [{ resourceUri: 'd:/Repo/main/Src/Sub/file.txt', contextValue: 'M' }])],
      ROOT_A,
      'tree',
    )
    const top = folders(snap.childrenMap, 'group:changes')
    expect(top.map((f) => f.name)).toEqual(['Src/Sub'])
    const files = (snap.childrenMap.get(top[0]!.id) ?? []).filter((n) => n.kind === 'file')
    expect(files).toHaveLength(1)
  })

  it('list mode: dir label is the root-relative dirname, not the absolute path', () => {
    const snap = buildSnapshot(
      [group('changes', 1, [{ resourceUri: 'd:/Repo/main/src/file.txt', contextValue: 'M' }])],
      ROOT_A,
      'list',
    )
    const children = snap.childrenMap.get('group:changes') ?? []
    const file = children.find((n) => n.kind === 'file')
    expect(file && 'dir' in file ? file.dir : undefined).toBe('src')
  })

  it('still falls back to the absolute path when the root truly does not prefix it', () => {
    const elsewhere = 'E:/other/src/file.txt'
    const snap = buildSnapshot(
      [group('changes', 1, [{ resourceUri: elsewhere, contextValue: 'M' }])],
      ROOT_A,
      'list',
    )
    const children = snap.childrenMap.get('group:changes') ?? []
    const file = children.find((n) => n.kind === 'file')
    expect(file && 'dir' in file ? file.dir : undefined).toBe('E:/other/src')
  })
})

describe('ScmView — nested groups (parentId)', () => {
  it('nests a child group under its parent group node instead of at top level', () => {
    const snap = buildSnapshot(
      [
        group('cl:5', 1, [{ resourceUri: `${ROOT}/a.txt`, contextValue: 'E' }]),
        group('shelved:5', 2, [{ resourceUri: '//depot/a.txt', contextValue: 'S' }], 'cl:5'),
      ],
      ROOT,
      'list',
    )

    // Only the parent changelist is a top-level group; the shelved group is nested.
    const topGroups = snap.roots.filter((n) => n.kind === 'group')
    expect(topGroups.map((n) => n.id)).toEqual(['group:cl:5'])

    // The shelved group node hangs under the changelist group, after its files.
    const clChildren = snap.childrenMap.get('group:cl:5') ?? []
    const nestedGroup = clChildren.find((n) => n.kind === 'group')
    expect(nestedGroup?.id).toBe('group:shelved:5')
    // Its parent is recorded so keyboard navigation / reveal works.
    expect(snap.parentMap.get('group:shelved:5')?.id).toBe('group:cl:5')
    // The shelved file hangs under the nested group.
    const shelvedFiles = (snap.childrenMap.get('group:shelved:5') ?? []).filter(
      (n) => n.kind === 'file',
    )
    expect(shelvedFiles).toHaveLength(1)
  })

  it('falls back to top level when the parent group is absent', () => {
    const snap = buildSnapshot(
      [group('shelved:9', 1, [{ resourceUri: '//depot/x.txt', contextValue: 'S' }], 'cl:9')],
      ROOT,
      'list',
    )
    expect(snap.roots.filter((n) => n.kind === 'group').map((n) => n.id)).toEqual([
      'group:shelved:9',
    ])
  })
})

describe('groupIconName', () => {
  it('gives the default and numbered changelists the same (changelist) glyph', () => {
    // The whole point of the icon: sibling changelists read as one category, so
    // the default group no longer looks unlike a numbered one.
    expect(groupIconName('default')).toBe('changelist')
    expect(groupIconName('cl:100918')).toBe('changelist')
  })

  it('distinguishes resolve and shelved groups', () => {
    expect(groupIconName('resolve')).toBe('merge')
    expect(groupIconName('shelved:5')).toBe('archive')
  })

  it('returns undefined for unrecognized group ids (no icon rendered)', () => {
    expect(groupIconName('workingTree')).toBeUndefined()
    expect(groupIconName('index')).toBeUndefined()
    expect(groupIconName('reconcile')).toBeUndefined()
  })
})

describe('ScmView — review group action', () => {
  const REVIEW_BTN = `scm-title-action-${OpenScmGroupReviewAction.ID}`
  const disposables: IDisposable[] = []

  afterEach(() => {
    cleanup()
    while (disposables.length > 0) disposables.pop()?.dispose()
    _resetScmTreeStateForTests()
    scmViewState._resetForTests()
  })

  function mountScm() {
    disposables.push(registerAction2(OpenScmGroupReviewAction))
    const executeCommand = vi.fn(async () => undefined)
    const scm = new ScmService()
    const services = new ServiceCollection()
    services.set(IScmService, scm)
    services.set(ICommandService, { _serviceBrand: undefined, executeCommand } as never)
    services.set(IEditorGroupsService, {
      _serviceBrand: undefined,
      activeGroup: { activeEditor: undefined },
    } as never)
    services.set(IStorageService, {
      _serviceBrand: undefined,
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
      onDidChangeWorkspaceScope: Event.None,
    } as never)
    services.set(IEditorResolverService, {
      _serviceBrand: undefined,
      registerEditor: () => ({ dispose() {} }),
      resolveEditors: () => [],
      openEditor: () => Promise.resolve(undefined),
    } as never)
    render(
      <ServicesContext.Provider value={new InstantiationService(services)}>
        <ScmView />
      </ServicesContext.Provider>,
    )
    return { scm, executeCommand }
  }

  it('shows review buttons for reviewable groups, excludes resolve, and keeps collapse state', async () => {
    disposables.push(
      CommandsRegistry.registerCommand('git.getChangeContent', () => null),
      CommandsRegistry.registerCommand('perforce.getChangeContent', () => null),
    )
    const { scm, executeCommand } = mountScm()
    await act(async () => {
      await scm.$registerSourceControl(0, 'git', 'Git', 'X:/repo')
      await scm.$registerGroup(0, 1, 'index', 'Staged Changes')
      await scm.$registerGroup(0, 2, 'workingTree', 'Changes')
      await scm.$updateGroupResourceStates(2, [{ resourceUri: 'X:/repo/a.txt', contextValue: 'M' }])
      await scm.$registerSourceControl(1, 'perforce', 'Perforce', 'X:/repo-p4')
      await scm.$registerGroup(1, 3, 'default', 'Default Changelist')
      await scm.$registerGroup(1, 4, 'resolve', 'Needs Resolve')
    })
    await screen.findByText('Changes')

    const buttons = screen.getAllByTestId(REVIEW_BTN)
    expect(buttons).toHaveLength(2)
    const workingBtn = buttons[1] as HTMLElement
    const row = workingBtn.closest('[role="treeitem"]') as HTMLElement
    const expandedBefore = row.getAttribute('aria-expanded')

    fireEvent.click(workingBtn)
    expect(row.getAttribute('aria-expanded')).toBe(expandedBefore)
    expect(executeCommand).toHaveBeenCalledWith(OpenScmGroupReviewAction.ID, {
      rootUri: 'X:/repo',
      sourceControlId: 'git',
      scmResourceGroupId: 'workingTree',
    })

    act(() => scmViewState.setSelectedRepo('X:/repo-p4'))
    await screen.findByText('Default Changelist')
    expect(screen.getAllByTestId(REVIEW_BTN)).toHaveLength(1)
  })
})
