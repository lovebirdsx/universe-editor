/*---------------------------------------------------------------------------------------------
 *  Git's CHANGES group (workingTree) and Perforce's pending changelists
 *  (default / cl:<n>) expose a review button that opens the multi-file review
 *  tab for that group; staged, shelved and resolve groups do not.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  Event,
  ICommandService,
  IEditorGroupsService,
  IEditorResolverService,
  IEditorService,
  IStorageService,
  InstantiationService,
  ServiceCollection,
  type ICommandService as ICommandServiceType,
  type IEditorGroupsService as IEditorGroupsServiceType,
  type IEditorResolverService as IEditorResolverServiceType,
  type IEditorService as IEditorServiceType,
  type IEditorInput,
  type IOpenEditorServiceOptions,
  type IStorageService as IStorageServiceType,
} from '@universe-editor/platform'
import { ScmView } from '../ScmView.js'
import { _resetScmTreeStateForTests } from '../scmTreeState.js'
import { IScmService, ScmService } from '../../../services/extensions/ScmService.js'
import { ChangesReviewEditorInput } from '../../../services/editor/ChangesReviewEditorInput.js'
import { ServicesContext } from '../../useService.js'

const ROOT = 'D:/repo'
const FILE = `${ROOT}/a.txt`

const stubStorage: IStorageServiceType = {
  _serviceBrand: undefined,
  async get() {
    return undefined
  },
  async set() {},
  async remove() {},
  onDidChangeWorkspaceScope: Event.None,
}

function setup() {
  const opened: IEditorInput[] = []
  const scm = new ScmService()
  const services = new ServiceCollection()
  services.set(IScmService, scm)
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand: () => Promise.resolve(undefined),
  } as unknown as ICommandServiceType)
  services.set(IEditorGroupsService, {
    _serviceBrand: undefined,
    activeGroup: { activeEditor: undefined },
  } as unknown as IEditorGroupsServiceType)
  services.set(IEditorService, {
    _serviceBrand: undefined,
    openEditor(input: IEditorInput, _options?: IOpenEditorServiceOptions) {
      opened.push(input)
      return Promise.resolve(undefined)
    },
  } as unknown as IEditorServiceType)
  services.set(IStorageService, stubStorage)
  services.set(IEditorResolverService, {
    _serviceBrand: undefined,
    registerEditor: () => ({ dispose() {} }),
    resolveEditors: () => [],
    openEditor: () => Promise.resolve(undefined),
  } as unknown as IEditorResolverServiceType)
  const inst = new InstantiationService(services)
  render(
    <ServicesContext.Provider value={inst}>
      <ScmView />
    </ServicesContext.Provider>,
  )
  return { scm, opened }
}

async function seedGroups(scm: ScmService): Promise<void> {
  await act(async () => {
    await scm.$registerSourceControl(0, 'git', 'Git', ROOT)
    await scm.$registerGroup(0, 1, 'index', 'Staged Changes')
    await scm.$registerGroup(0, 2, 'workingTree', 'Changes')
    await scm.$updateGroupResourceStates(2, [
      {
        resourceUri: FILE,
        contextValue: 'M',
        command: {
          command: 'git.openChange',
          title: 'Open Changes',
          arguments: [{ resourceUri: FILE }],
        },
      },
    ])
  })
}

beforeEach(() => _resetScmTreeStateForTests())
afterEach(() => {
  cleanup()
  _resetScmTreeStateForTests()
})

async function seedPerforceGroups(scm: ScmService): Promise<void> {
  await act(async () => {
    await scm.$registerSourceControl(0, 'perforce', 'Perforce', ROOT)
    await scm.$registerGroup(0, 1, 'default', 'Default Changelist')
    await scm.$registerGroup(0, 2, 'cl:1234', 'Changelist 1234')
    await scm.$registerGroup(0, 3, 'shelved:1234', 'Shelved 1234')
  })
}

describe('ScmView — review entry', () => {
  it('shows the review button only on the working-tree group', async () => {
    const { scm } = setup()
    await seedGroups(scm)
    await screen.findByText('Changes')

    expect(screen.getAllByTestId('scm-group-review')).toHaveLength(1)
  })

  it('opens a review tab for the working-tree group without toggling it', async () => {
    const { scm, opened } = setup()
    await seedGroups(scm)
    const button = await screen.findByTestId('scm-group-review')
    const row = button.closest('[role="treeitem"]') as HTMLElement
    const expandedBefore = row.getAttribute('aria-expanded')

    fireEvent.click(button)

    await waitFor(() => expect(opened).toHaveLength(1))
    expect(row.getAttribute('aria-expanded')).toBe(expandedBefore)
    const input = opened[0]
    expect(input).toBeInstanceOf(ChangesReviewEditorInput)
    expect((input as ChangesReviewEditorInput).target).toEqual({
      kind: 'scm',
      providerId: 'git',
      rootUri: ROOT,
      groupId: 'workingTree',
    })
  })

  it('shows the review button on perforce pending changelists only', async () => {
    const { scm } = setup()
    await seedPerforceGroups(scm)
    await screen.findByText('Default Changelist')

    // default + cl:1234 are pending changelists; shelved:1234 is not reviewable.
    expect(screen.getAllByTestId('scm-group-review')).toHaveLength(2)
  })

  it('opens the review tab for the clicked perforce changelist', async () => {
    const { scm, opened } = setup()
    await seedPerforceGroups(scm)
    await screen.findByText('Changelist 1234')

    fireEvent.click(screen.getAllByTestId('scm-group-review')[1] as HTMLElement)

    await waitFor(() => expect(opened).toHaveLength(1))
    expect((opened[0] as ChangesReviewEditorInput).target).toEqual({
      kind: 'scm',
      providerId: 'perforce',
      rootUri: ROOT,
      groupId: 'cl:1234',
    })
  })
})
