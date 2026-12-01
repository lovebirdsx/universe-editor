/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  SessionChangesViewToolbar — the list/tree toggle flips
 *  sessionChangesViewState.viewMode; the collapse/expand-all buttons (tree mode
 *  only) bump the shared signal counters consumed by SessionChangesView.
 *--------------------------------------------------------------------------------------------*/

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ICommandService,
  InstantiationService,
  ServiceCollection,
  observableValue,
} from '@universe-editor/platform'
import { ServicesContext } from '../../useService.js'
import { SessionChangesViewToolbar } from '../SessionChangesViewToolbar.js'
import { sessionChangesViewState } from '../sessionChangesViewState.js'
import {
  IAcpSessionService,
  type IAcpSession,
} from '../../../services/acp/session/acpSessionService.js'
import { OpenChangesReviewAction } from '../../../actions/diffActions.js'

function renderToolbar(services = new ServiceCollection()) {
  return render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <SessionChangesViewToolbar />
    </ServicesContext.Provider>,
  )
}

function servicesWithSession(sessionId: string) {
  const executeCommand = vi.fn(async () => undefined)
  const services = new ServiceCollection()
  services.set(IAcpSessionService, {
    _serviceBrand: undefined,
    activeSession: observableValue<IAcpSession | undefined>('test.activeSession', {
      sessionIdOnAgent: observableValue('test.sessionIdOnAgent', sessionId),
    } as unknown as IAcpSession),
  } as never)
  services.set(ICommandService, { _serviceBrand: undefined, executeCommand } as never)
  return { services, executeCommand }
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

  it('disables without an active session and opens a review for the active one', () => {
    renderToolbar()
    expect((screen.getByTestId('session-changes-review') as HTMLButtonElement).disabled).toBe(true)

    cleanup()
    const { services, executeCommand } = servicesWithSession('agent-session-1')
    renderToolbar(services)
    fireEvent.click(screen.getByTestId('session-changes-review'))
    expect(executeCommand).toHaveBeenCalledWith(OpenChangesReviewAction.ID, {
      kind: 'session',
      sessionId: 'agent-session-1',
    })
  })
})
