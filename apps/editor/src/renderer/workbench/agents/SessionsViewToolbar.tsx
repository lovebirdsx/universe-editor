/*---------------------------------------------------------------------------------------------
 *  SessionsViewToolbar — the title-bar actions for the Sessions view, rendered in the
 *  view's ViewPane header via the view toolbar registry: search, filter, New,
 *  choose-agent and refresh over the session list. Narrow headers collapse the
 *  lower-priority actions into a "More actions" menu so buttons never overlap
 *  the title or each other.
 *--------------------------------------------------------------------------------------------*/

import { useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { ICommandService, localize, runWithInvocationModifiers } from '@universe-editor/platform'
import { resolveOpenTarget } from '../../services/editor/openTarget.js'
import { ChevronDown, Filter, MoreHorizontal, Plus, RefreshCw, Search, Zap } from 'lucide-react'
import { IconButton, ListMenu, type ListMenuEntry } from '@universe-editor/workbench-ui'
import { OpenTriggerManagerAction } from '../../actions/triggerActions.js'
import { useObservable, useService } from '../useService.js'
import { IAcpSessionService } from '../../services/acp/session/acpSessionService.js'
import { IAcpAgentRegistry, agentIconId } from '../../services/acp/acpAgentRegistry.js'
import { IAcpSessionFilterService } from '../../services/acp/session/acpSessionFilterService.js'
import { renderMenuIcon } from '../icons/menuIcon.js'
import { AgentIcon } from './agentIcon.js'
import { SessionsFilterPopover } from './SessionsFilterPopover.js'
import styles from './agents.module.css'

export function SessionsViewToolbar() {
  const service = useService(IAcpSessionService)
  const registry = useService(IAcpAgentRegistry)
  const commands = useService(ICommandService)
  const filterService = useService(IAcpSessionFilterService)
  const searchOpen = useObservable(filterService.searchOpen)
  const filterDefault = useObservable(filterService.isFilterDefault)
  const defaultAgentId = useObservable(registry.defaultAgentIdObs)
  const [refreshing, setRefreshing] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const [more, setMore] = useState<{ x: number; y: number; keyboard: boolean } | null>(null)
  const moreRef = useRef<HTMLButtonElement | null>(null)

  const handleRefresh = () => {
    if (refreshing) return
    setRefreshing(true)
    void service.refreshSessions().finally(() => setRefreshing(false))
  }

  const openTriggerManager = () => {
    void commands.executeCommand(OpenTriggerManagerAction.ID)
  }

  const createPlainSession = () => {
    void service.createSession(registry.defaultAgentId())
  }

  const newScopeLabel = localize('acp.newSession.withScope', 'New session in…')
  const selectAgentLabel = localize('acp.selectAgent', 'Choose agent…')
  const moreLabel = localize('acp.sessions.moreActions', 'More actions…')

  const moreItems: ListMenuEntry[] = [
    {
      kind: 'item',
      id: 'trigger-manager',
      label: localize('trigger.manager.openFromSessions', 'Trigger manager'),
      icon: 'zap',
      run: openTriggerManager,
    },
    {
      kind: 'item',
      id: 'search',
      label: localize('acp.sessions.search', 'Search sessions'),
      icon: 'search',
      run: () => filterService.toggleSearch(),
    },
    {
      kind: 'item',
      id: 'filter',
      label: localize('acp.filter.menu', 'Filter sessions'),
      icon: 'filter',
      run: () => setFilterOpen((v) => !v),
    },
    {
      kind: 'item',
      id: 'new-session',
      label: localize('acp.newSession', 'New session'),
      icon: 'add',
      run: createPlainSession,
    },
    {
      kind: 'item',
      id: 'new-session-with-scope',
      label: newScopeLabel,
      icon: 'chevron-down',
      run: () => {
        void commands.executeCommand('workbench.action.agent.newSessionWithScope')
      },
    },
    {
      kind: 'item',
      id: 'select-agent',
      label: selectAgentLabel,
      icon: agentIconId(defaultAgentId),
      run: () => {
        void commands.executeCommand('workbench.action.agent.selectAgent')
      },
    },
    {
      kind: 'item',
      id: 'refresh',
      label: localize('acp.refreshSessions', 'Refresh session list'),
      icon: 'refresh',
      disabled: refreshing,
      run: handleRefresh,
    },
  ]

  const openMore = (e: ReactMouseEvent) => {
    const rect = moreRef.current?.getBoundingClientRect()
    if (!rect) return
    // detail 0 means Enter/Space activated the button rather than a mouse
    // click — a keyboard user gets the first entry highlighted.
    setMore({ x: Math.max(4, rect.right - 200), y: rect.bottom, keyboard: e.detail === 0 })
  }

  return (
    <span className={styles['viewToolbar']}>
      <IconButton
        label={localize('trigger.manager.openFromSessions', 'Trigger manager')}
        command={OpenTriggerManagerAction.ID}
        onClick={openTriggerManager}
        className={styles['sessionsToolbarTier1']}
        data-testid="sessions-open-trigger-manager"
      >
        <Zap size={14} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label={localize('acp.sessions.search', 'Search sessions')}
        active={searchOpen}
        onClick={() => filterService.toggleSearch()}
        className={styles['sessionsToolbarTier3']}
        data-testid="acp-session-search"
      >
        <Search size={14} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label={localize('acp.filter.menu', 'Filter sessions')}
        active={filterOpen || !filterDefault}
        onClick={() => setFilterOpen((v) => !v)}
        aria-expanded={filterOpen}
        aria-haspopup="menu"
        className={styles['sessionsToolbarTier3']}
        data-testid="acp-session-filter"
      >
        <Filter size={14} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label={localize('acp.newSession', 'New session')}
        command="workbench.action.agent.newSession"
        onClick={(e) => {
          // Plain click keeps the session in this view; Ctrl/Alt open its tab
          // to the side / in a new window via the command.
          if (resolveOpenTarget(e) === 'default') {
            createPlainSession()
            return
          }
          void runWithInvocationModifiers(e, () =>
            commands.executeCommand('workbench.action.agent.newSession'),
          )
        }}
        data-testid="acp-new-session"
      >
        <Plus size={14} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label={newScopeLabel}
        command="workbench.action.agent.newSessionWithScope"
        onClick={() => void commands.executeCommand('workbench.action.agent.newSessionWithScope')}
        className={styles['sessionsToolbarTier1']}
        data-testid="acp-new-session-scope"
      >
        <ChevronDown size={14} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        label={selectAgentLabel}
        command="workbench.action.agent.selectAgent"
        data-tooltip={localize('acp.selectAgent.titled', 'Choose agent… (current: {name})', {
          name: defaultAgentId,
        })}
        onClick={() => void commands.executeCommand('workbench.action.agent.selectAgent')}
        className={styles['sessionsToolbarTier3']}
        data-testid="acp-select-agent"
      >
        <AgentIcon agentId={defaultAgentId} size={14} />
      </IconButton>
      <IconButton
        label={localize('acp.refreshSessions', 'Refresh session list')}
        command="workbench.action.agent.refreshSessions"
        onClick={handleRefresh}
        disabled={refreshing}
        className={styles['sessionsToolbarTier2']}
        data-testid="acp-refresh-sessions"
      >
        <RefreshCw
          size={14}
          strokeWidth={1.75}
          className={refreshing ? styles['spin'] : undefined}
        />
      </IconButton>
      <IconButton
        ref={moreRef}
        label={moreLabel}
        active={more !== null}
        onClick={openMore}
        aria-haspopup="menu"
        aria-expanded={more !== null}
        className={styles['sessionsToolbarOverflow']}
        data-testid="acp-sessions-toolbar-overflow"
      >
        <MoreHorizontal size={14} strokeWidth={1.75} />
      </IconButton>
      {more && (
        <ListMenu
          items={moreItems}
          anchor={{ x: more.x, y: more.y }}
          autoFocusFirst={more.keyboard}
          renderIcon={renderMenuIcon}
          onClose={() => setMore(null)}
          {...(moreRef.current?.ownerDocument
            ? { targetDocument: moreRef.current.ownerDocument }
            : {})}
        />
      )}
      {filterOpen && <SessionsFilterPopover onDismiss={() => setFilterOpen(false)} />}
    </span>
  )
}
