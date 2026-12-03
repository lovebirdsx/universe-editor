/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  RemoteExplorerMenuContribution — right-click menu items for Remote Explorer
 *  rows. Gated by the scoped keys the view's RemoteContextMenu seeds:
 *    remoteRowKind   'sshTarget' | 'wslTarget' | 'connection' | 'recent'
 *    remoteRowState  connection state ('' for a target with no live connection)
 *    remoteRowManual manually-added SSH host (forgettable)
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  type IWorkbenchContribution,
  MenuId,
  MenuRegistry,
} from '@universe-editor/platform'
import {
  CloseConnectionAction,
  ConnectToHostAction,
  OpenFolderOnHostAction,
  RemoveManualHostAction,
  RetryConnectionAction,
  StopRemoteServerAction,
} from '../actions/remoteActions.js'
import {
  OpenWorkspaceInCurrentWindowAction,
  OpenWorkspaceInNewWindowAction,
  RemoveRecentWorkspaceAction,
} from '../actions/workspaceActions.js'

export class RemoteExplorerMenuContribution extends Disposable implements IWorkbenchContribution {
  constructor() {
    super()

    // Connect — only for targets with no live connection (empty state string).
    for (const kind of ['sshTarget', 'wslTarget'] as const) {
      this._register(
        MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
          command: ConnectToHostAction.ID,
          icon: 'connect',
          when: `remoteRowKind == '${kind}' && !remoteRowState`,
          group: '1_connect',
          order: 1,
        }),
      )
    }

    this._register(
      MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
        command: OpenFolderOnHostAction.ID,
        icon: 'folder-opened',
        when: "remoteRowState == 'connected'",
        group: '1_connect',
        order: 2,
      }),
    )
    this._register(
      MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
        command: RetryConnectionAction.ID,
        icon: 'retry',
        when: "remoteRowState == 'failed'",
        group: '1_connect',
        order: 3,
      }),
    )

    // Connection lifecycle — live or failed rows. A failed target row's
    // `remoteRowKind` is its target kind (e.g. sshTarget), so this matcher
    // cannot be folded into the kind-scoped loop below.
    this._register(
      MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
        command: CloseConnectionAction.ID,
        icon: 'disconnect',
        when: "remoteRowState == 'failed'",
        group: '2_connection',
        order: 1,
      }),
    )
    for (const state of ['connected', 'reconnecting'] as const) {
      this._register(
        MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
          command: CloseConnectionAction.ID,
          icon: 'disconnect',
          when: `remoteRowKind == 'connection' && remoteRowState == '${state}'`,
          group: '2_connection',
          order: 1,
        }),
      )
    }
    this._register(
      MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
        command: StopRemoteServerAction.ID,
        icon: 'stop-server',
        when: "remoteRowKind == 'connection' && remoteRowState == 'connected'",
        group: '2_connection',
        order: 2,
      }),
    )

    this._register(
      MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
        command: RemoveManualHostAction.ID,
        icon: 'trash',
        when: "remoteRowKind == 'sshTarget' && remoteRowManual",
        group: '3_manage',
        order: 1,
      }),
    )
    // Recent-remote-workspace rows: open targets (current vs new window) on top.
    this._register(
      MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
        command: OpenWorkspaceInCurrentWindowAction.ID,
        icon: 'window',
        when: "remoteRowKind == 'recent'",
        group: '1_open',
        order: 1,
      }),
    )
    this._register(
      MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
        command: OpenWorkspaceInNewWindowAction.ID,
        icon: 'empty-window',
        when: "remoteRowKind == 'recent'",
        group: '1_open',
        order: 2,
      }),
    )
    this._register(
      MenuRegistry.addMenuItem(MenuId.RemoteExplorerContext, {
        command: RemoveRecentWorkspaceAction.ID,
        icon: 'remove',
        when: "remoteRowKind == 'recent'",
        group: '3_manage',
        order: 2,
      }),
    )
  }
}
