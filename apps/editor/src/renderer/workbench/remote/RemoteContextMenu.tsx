/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  RemoteContextMenu — the right-click menu for Remote Explorer rows. Thin
 *  wrapper over the workbench-ui ContextMenu: items come from MenuRegistry
 *  (RemoteExplorerMenuContribution registers them at BlockStartup), gated by
 *  the per-row scoped keys seeded here (same pattern as ExplorerContextMenu).
 *  The row's identifier (host authority or recent folder URI) is passed as the
 *  command's first argument.
 *--------------------------------------------------------------------------------------------*/

import { useMemo } from 'react'
import { ICommandService, IContextKeyService, MenuId } from '@universe-editor/platform'
import { ContextMenu } from '@universe-editor/workbench-ui'
import type { RemoteConnectionStateDto } from '../../../shared/ipc/remoteStatusService.js'
import { renderMenuIcon } from '../icons/menuIcon.js'
import { useContextMenuMemory } from '../contextMenu/useContextMenuMemory.js'
import { useScopedContextKey } from '../useScopedContextKey.js'
import { useService } from '../useService.js'

export type RemoteRowMenuKind = 'sshTarget' | 'wslTarget' | 'connection' | 'recent'

export interface RemoteMenuState {
  readonly x: number
  readonly y: number
  /** Raised by the ContextMenu key / Shift+F10 — open with the first row highlighted. */
  readonly keyboard?: boolean
  readonly target: {
    readonly kind: RemoteRowMenuKind
    readonly state: RemoteConnectionStateDto | undefined
    /** The host is explicitly paused; menu shows Resume instead of connect actions. */
    readonly ignored: boolean
    readonly manual: boolean
    /** ssh/wsl/connection rows: the authority; recent rows: the folder URI string. */
    readonly arg: string
  }
}

interface Props {
  readonly state: RemoteMenuState
  readonly onClose: () => void
}

export function RemoteContextMenu({ state, onClose }: Props) {
  const commandService = useService(ICommandService)
  const contextKeyService = useService(IContextKeyService)
  const { kind, state: rowState, ignored, manual } = state.target

  const scoped = useScopedContextKey(contextKeyService, {
    remoteRowKind: kind,
    remoteRowState: rowState ?? '',
    remoteRowIgnored: ignored,
    remoteRowManual: manual,
  })

  const args = useMemo(() => [state.target.arg], [state.target.arg])
  const memory = useContextMenuMemory()

  return (
    <ContextMenu
      menuId={MenuId.RemoteExplorerContext}
      anchor={{ x: state.x, y: state.y }}
      args={args}
      commandService={commandService}
      contextKeyService={scoped}
      renderIcon={renderMenuIcon}
      autoFocusFirst={state.keyboard === true}
      {...(memory ? { memory } : {})}
      contextTag={kind}
      onClose={onClose}
    />
  )
}
