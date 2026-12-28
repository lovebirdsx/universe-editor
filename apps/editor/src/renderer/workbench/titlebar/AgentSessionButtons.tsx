/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AgentSessionButtons — title-bar (right side) agent actions: split `+▾`
 *  (new session / new session in…), and Choose agent (shows the current default
 *  agent's icon). Session creation lives here; Choose Agent only switches the
 *  default agent.
 *--------------------------------------------------------------------------------------------*/

import { useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { IconButton, ListMenu, type ListMenuEntry } from '@universe-editor/workbench-ui'
import { ICommandService, localize, runWithInvocationModifiers } from '@universe-editor/platform'
import { ChevronDown, Plus } from 'lucide-react'
import { useObservable, useService } from '../useService.js'
import { IAcpAgentRegistry } from '../../services/acp/acpAgentRegistry.js'
import { AgentIcon } from '../agents/agentIcon.js'
import styles from './AgentSessionButtons.module.css'

export function AgentSessionButtons() {
  const commands = useService(ICommandService)
  const registry = useService(IAcpAgentRegistry)
  const defaultAgentId = useObservable(registry.defaultAgentIdObs)
  const [menu, setMenu] = useState<{ x: number; y: number; keyboard: boolean } | null>(null)
  const scopeRef = useRef<HTMLButtonElement | null>(null)

  let defaultAgentName = defaultAgentId
  try {
    defaultAgentName = registry.get(defaultAgentId).name
  } catch {
    defaultAgentName = defaultAgentId
  }

  const newSessionLabel = localize('acp.newSession', 'New session')
  const newSessionTitled = localize('acp.newSession.titled', 'New {name} session', {
    name: defaultAgentName,
  })
  const scopeLabel = localize('acp.newSession.withScope', 'New session in…')
  const scopeItems: ListMenuEntry[] = [
    {
      kind: 'item',
      id: 'new-session-with-scope',
      label: scopeLabel,
      run: () => {
        void commands.executeCommand('workbench.action.agent.newSessionWithScope')
      },
    },
  ]

  const openScopeMenu = (e: ReactMouseEvent) => {
    const rect = scopeRef.current?.getBoundingClientRect()
    if (!rect) return
    // detail 0 means Enter/Space activated the button rather than a mouse click.
    setMenu({ x: Math.max(4, rect.right - 200), y: rect.bottom, keyboard: e.detail === 0 })
  }

  return (
    <div className={styles['buttons']}>
      <IconButton
        label={newSessionLabel}
        data-tooltip={newSessionTitled}
        command="workbench.action.agent.newSession"
        onClick={(e) =>
          void runWithInvocationModifiers(e, () =>
            commands.executeCommand('workbench.action.agent.newSession'),
          )
        }
        data-testid="titlebar-new-session"
      >
        <Plus size={14} strokeWidth={1.75} />
      </IconButton>
      <IconButton
        ref={scopeRef}
        label={scopeLabel}
        active={menu !== null}
        onClick={openScopeMenu}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        data-testid="titlebar-new-session-scope"
      >
        <ChevronDown size={14} strokeWidth={1.75} />
      </IconButton>
      {menu && (
        <ListMenu
          items={scopeItems}
          anchor={{ x: menu.x, y: menu.y }}
          autoFocusFirst={menu.keyboard}
          onClose={() => setMenu(null)}
          {...(scopeRef.current?.ownerDocument
            ? { targetDocument: scopeRef.current.ownerDocument }
            : {})}
        />
      )}
      <IconButton
        label={localize('acp.selectAgent', 'Choose agent…')}
        command="workbench.action.agent.selectAgent"
        data-tooltip={localize('acp.selectAgent.titled', 'Choose agent… (current: {name})', {
          name: defaultAgentId,
        })}
        onClick={() => void commands.executeCommand('workbench.action.agent.selectAgent')}
        data-testid="titlebar-select-agent"
      >
        <AgentIcon agentId={defaultAgentId} size={13} />
      </IconButton>
    </div>
  )
}
