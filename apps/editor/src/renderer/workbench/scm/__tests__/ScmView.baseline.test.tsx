/*---------------------------------------------------------------------------------------------
 *  Baseline mode in the SCM view: a banner identifies the active baseline commit,
 *  the commit box is hidden, and only the `baseline` group is rendered even if
 *  other groups still carry rows.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  type ICommandService as ICommandServiceType,
  type IDisposable,
} from '@universe-editor/platform'
import { ScmView } from '../ScmView.js'
import { _resetScmTreeStateForTests } from '../scmTreeState.js'
import { IScmService, ScmService } from '../../../services/extensions/ScmService.js'
import { ServicesContext } from '../../useService.js'

const BASELINE = {
  hash: 'b'.repeat(40),
  shortHash: 'bbbbbbb',
  subject: 'first commit',
}

function mountScm(): { scm: ScmService; executeCommand: ReturnType<typeof vi.fn> } {
  const scm = new ScmService()
  const executeCommand = vi.fn().mockResolvedValue(undefined)
  const services = new ServiceCollection()
  services.set(IScmService, scm)
  services.set(ICommandService, { _serviceBrand: undefined, executeCommand } as ICommandServiceType)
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

beforeEach(() => _resetScmTreeStateForTests())
afterEach(() => {
  cleanup()
  _resetScmTreeStateForTests()
})

describe('ScmView — baseline mode', () => {
  const disposables: IDisposable[] = []
  afterEach(() => {
    for (const d of disposables.splice(0)) d.dispose()
  })

  it('shows the banner, hides the commit box, renders only the baseline group and clears via command', async () => {
    disposables.push(
      CommandsRegistry.registerCommand('git.pickBaseline', () => undefined),
      CommandsRegistry.registerCommand('git.clearBaseline', () => undefined),
    )
    const { scm, executeCommand } = mountScm()

    await act(async () => {
      await scm.$registerSourceControl(0, 'git', 'Git', 'D:/repo')
      await scm.$registerGroup(0, 1, 'workingTree', 'Changes')
      await scm.$registerGroup(0, 2, 'baseline', 'Changes vs bbbbbbb')
      await scm.$updateGroupResourceStates(1, [
        { resourceUri: 'D:/repo/other.ts', contextValue: 'M' },
      ])
      await scm.$updateGroupResourceStates(2, [{ resourceUri: 'D:/repo/a.ts', contextValue: 'M' }])
      await scm.$updateSourceControl(0, {
        count: 1,
        baseline: BASELINE,
        acceptInputCommand: { command: 'git.commit', title: 'Commit' },
      })
    })

    const banner = await screen.findByTestId('scm-baseline-banner')
    expect(banner.textContent).toContain('Baseline: bbbbbbb first commit')
    expect(document.querySelector('textarea')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Commit' })).toBeNull()
    // Only the baseline group's rows render; the working group stays out.
    expect(await screen.findByText('Changes vs bbbbbbb')).toBeTruthy()
    expect(await screen.findByText('a.ts')).toBeTruthy()
    expect(screen.queryByText('Changes')).toBeNull()
    expect(screen.queryByText('other.ts')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(executeCommand).toHaveBeenCalledWith('git.clearBaseline', {
      rootUri: 'D:/repo',
      sourceControlId: 'git',
    })

    await act(async () => {
      await scm.$updateSourceControl(0, { baseline: null })
    })
    expect(screen.queryByTestId('scm-baseline-banner')).toBeNull()
    expect(document.querySelector('textarea')).not.toBeNull()
    expect(await screen.findByText('Changes')).toBeTruthy()
    expect(await screen.findByText('other.ts')).toBeTruthy()
    expect(screen.queryByText('Changes vs bbbbbbb')).toBeNull()
  })

  it('omits baseline buttons when the provider does not register the commands', async () => {
    const { scm } = mountScm()
    await act(async () => {
      await scm.$registerSourceControl(0, 'acme', 'Acme', 'D:/repo')
      await scm.$updateSourceControl(0, { baseline: BASELINE })
    })
    await screen.findByTestId('scm-baseline-banner')
    expect(screen.queryByRole('button', { name: 'Switch' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
  })
})
