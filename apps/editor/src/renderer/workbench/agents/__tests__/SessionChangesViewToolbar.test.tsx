/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  SessionChangesViewToolbar — the list/tree toggle flips
 *  sessionChangesViewState.viewMode; the collapse/expand-all buttons (tree mode
 *  only) bump the shared signal counters consumed by SessionChangesView.
 *--------------------------------------------------------------------------------------------*/

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  IEditorService,
  InstantiationService,
  ServiceCollection,
  observableValue,
  type IEditorInput,
  type IEditorService as IEditorServiceType,
  type IOpenEditorServiceOptions,
} from '@universe-editor/platform'
import { ServicesContext } from '../../useService.js'
import { SessionChangesViewToolbar } from '../SessionChangesViewToolbar.js'
import { sessionChangesViewState } from '../sessionChangesViewState.js'
import {
  IAcpSessionService,
  type IAcpSession,
  type IAcpSessionService as IAcpSessionServiceType,
} from '../../../services/acp/session/acpSessionService.js'
import { ChangesReviewEditorInput } from '../../../services/editor/ChangesReviewEditorInput.js'

function renderToolbar(services = new ServiceCollection()) {
  return render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <SessionChangesViewToolbar />
    </ServicesContext.Provider>,
  )
}

function servicesWithSession(sessionId: string | undefined) {
  const opened: IEditorInput[] = []
  const services = new ServiceCollection()
  services.set(IAcpSessionService, {
    _serviceBrand: undefined,
    activeSession: observableValue<IAcpSession | undefined>(
      'test.activeSession',
      sessionId === undefined
        ? undefined
        : ({
            sessionIdOnAgent: observableValue('test.sessionIdOnAgent', sessionId),
          } as unknown as IAcpSession),
    ),
  } as unknown as IAcpSessionServiceType)
  services.set(IEditorService, {
    _serviceBrand: undefined,
    openEditor(input: IEditorInput, _options?: IOpenEditorServiceOptions) {
      opened.push(input)
      return Promise.resolve(undefined)
    },
  } as unknown as IEditorServiceType)
  return { services, opened }
}

beforeEach(() => sessionChangesViewState._resetForTests())
afterEach(() => {
  cleanup()
  sessionChangesViewState._resetForTests()
})

describe('SessionChangesViewToolbar', () => {
  it('hides the collapse/expand-all buttons in list mode', () => {
    renderToolbar()
    expect(screen.getByTestId('session-changes-toggle-view-mode')).toBeTruthy()
    expect(screen.queryByTestId('scm-title-action-sessionChanges.collapseAll')).toBeNull()
    expect(screen.queryByTestId('scm-title-action-sessionChanges.expandAll')).toBeNull()
  })

  it('shows the collapse/expand-all buttons in tree mode and clicks bump the signals', () => {
    renderToolbar()
    act(() => {
      sessionChangesViewState.setViewMode('tree')
    })

    fireEvent.click(screen.getByTestId('scm-title-action-sessionChanges.collapseAll'))
    expect(sessionChangesViewState.collapseAllSignal.get()).toBe(1)
    fireEvent.click(screen.getByTestId('scm-title-action-sessionChanges.expandAll'))
    expect(sessionChangesViewState.expandAllSignal.get()).toBe(1)
  })

  it('disables the review button without an active session', () => {
    renderToolbar()
    expect((screen.getByTestId('session-changes-review') as HTMLButtonElement).disabled).toBe(true)
  })

  it('opens a review tab for the active session', async () => {
    const { services, opened } = servicesWithSession('agent-session-1')
    renderToolbar(services)

    fireEvent.click(screen.getByTestId('session-changes-review'))

    await waitFor(() => expect(opened).toHaveLength(1))
    const input = opened[0]
    expect(input).toBeInstanceOf(ChangesReviewEditorInput)
    expect((input as ChangesReviewEditorInput).target).toEqual({
      kind: 'session',
      sessionId: 'agent-session-1',
    })
  })
})
