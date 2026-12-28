/*---------------------------------------------------------------------------------------------
 *  Tests for SessionsViewToolbar — inline title-bar actions and the narrow-header
 *  overflow menu. The CSS container query that hides inline buttons is a layout
 *  concern (happy-dom has no layout), so these cover the shared action wiring:
 *  every action stays reachable from the "More actions" menu and runs the same
 *  command / service call as its inline button.
 *--------------------------------------------------------------------------------------------*/

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ICommandService,
  InstantiationService,
  ServiceCollection,
  observableValue,
} from '@universe-editor/platform'
import { ServicesContext } from '../../useService.js'
import { SessionsViewToolbar } from '../SessionsViewToolbar.js'
import { IAcpSessionService } from '../../../services/acp/session/acpSessionService.js'
import { IAcpAgentRegistry } from '../../../services/acp/acpAgentRegistry.js'
import { IAcpSessionFilterService } from '../../../services/acp/session/acpSessionFilterService.js'
import { OpenTriggerManagerAction } from '../../../actions/triggerActions.js'

afterEach(() => cleanup())

function makeHarness() {
  const executeCommand = vi.fn(async () => undefined)
  const refreshSessions = vi.fn(async () => undefined)
  const searchOpen = observableValue<boolean>('test.searchOpen', false)
  const toggleSearch = vi.fn(() => searchOpen.set(!searchOpen.get(), undefined, undefined))

  const services = new ServiceCollection()
  services.set(IAcpSessionService, {
    _serviceBrand: undefined,
    refreshSessions,
  } as never)
  // SessionsFilterPopover reads the agent list.
  services.set(IAcpAgentRegistry, {
    _serviceBrand: undefined,
    list: () => [],
  } as never)
  services.set(IAcpSessionFilterService, {
    _serviceBrand: undefined,
    searchOpen,
    query: observableValue('test.query', ''),
    sortMode: observableValue('test.sortMode', 'updated'),
    excludedAgentIds: observableValue<ReadonlySet<string>>('test.excludedAgents', new Set()),
    excludedStatuses: observableValue<ReadonlySet<string>>('test.excludedStatuses', new Set()),
    showArchived: observableValue('test.showArchived', false),
    sourceFilter: observableValue('test.source', 'all'),
    isFilterDefault: observableValue('test.isFilterDefault', true),
    setQuery: vi.fn(),
    openSearch: vi.fn(),
    closeSearch: vi.fn(),
    toggleSearch,
    setSortMode: vi.fn(),
    toggleAgent: vi.fn(),
    toggleStatus: vi.fn(),
    toggleArchived: vi.fn(),
    setSourceFilter: vi.fn(),
    resetFilters: vi.fn(),
    initialize: vi.fn(async () => undefined),
  } as never)
  services.set(ICommandService, { _serviceBrand: undefined, executeCommand } as never)

  return { services, executeCommand, refreshSessions, toggleSearch }
}

function renderToolbar(services = makeHarness().services) {
  return render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <SessionsViewToolbar />
    </ServicesContext.Provider>,
  )
}

describe('SessionsViewToolbar', () => {
  it('renders the remaining inline actions and drops the duplicated creation entries', () => {
    renderToolbar()
    for (const testId of [
      'sessions-open-trigger-manager',
      'acp-session-search',
      'acp-session-filter',
      'acp-refresh-sessions',
      'acp-sessions-toolbar-overflow',
    ]) {
      expect(screen.getByTestId(testId)).toBeTruthy()
    }
    for (const removed of ['acp-new-session', 'acp-new-session-scope', 'acp-select-agent']) {
      expect(screen.queryByTestId(removed)).toBeNull()
    }
  })

  it('keeps actions callable from the inline buttons', () => {
    const { services, executeCommand, refreshSessions, toggleSearch } = makeHarness()
    renderToolbar(services)

    fireEvent.click(screen.getByTestId('sessions-open-trigger-manager'))
    expect(executeCommand).toHaveBeenCalledWith(OpenTriggerManagerAction.ID)

    fireEvent.click(screen.getByTestId('acp-session-search'))
    expect(toggleSearch).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('acp-refresh-sessions'))
    expect(refreshSessions).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('acp-session-filter'))
    expect(screen.getByTestId('acp-sessions-filter-popover')).toBeTruthy()
  })

  it('opens the overflow menu with the remaining actions only and runs the picked action', () => {
    const { services, executeCommand, refreshSessions, toggleSearch } = makeHarness()
    renderToolbar(services)

    fireEvent.click(screen.getByTestId('acp-sessions-toolbar-overflow'))
    expect(screen.getAllByRole('menuitem')).toHaveLength(4)
    expect(screen.queryByRole('menuitem', { name: 'New session' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'New session in…' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Choose agent…' })).toBeNull()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Refresh session list' }))
    expect(refreshSessions).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('acp-sessions-toolbar-overflow'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Trigger manager' }))
    expect(executeCommand).toHaveBeenCalledWith(OpenTriggerManagerAction.ID)

    fireEvent.click(screen.getByTestId('acp-sessions-toolbar-overflow'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Search sessions' }))
    expect(toggleSearch).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('acp-sessions-toolbar-overflow'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Filter sessions' }))
    expect(screen.getByTestId('acp-sessions-filter-popover')).toBeTruthy()
  })
})
