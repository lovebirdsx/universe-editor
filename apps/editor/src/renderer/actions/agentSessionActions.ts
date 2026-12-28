/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Agent session lifecycle commands: new / cancel / open-view / focus-input /
 *  focus-timeline / toggle-focus / select-agent / resume / clear-history / refresh /
 *  switch-session / side-task navigation.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  GroupDirection,
  IDialogService,
  IConfigurationService,
  IContextKeyService,
  IEditorGroupsService,
  IEditorService,
  IFileDialogService,
  IHostService,
  IInstantiationService,
  ICommandService,
  ILoggerService,
  INotificationService,
  IQuickInputService,
  IUriIdentityService,
  IWindowsService,
  IWorkspaceService,
  ILayoutService,
  MenuId,
  REMOTE_SCHEME,
  Severity,
  URI,
  fsPathToWorkspaceUri,
  isWslAuthority,
  localize,
  localize2,
  wslUncPath,
  type IEditorGroup,
  type IQuickPickItem,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { writeClipboardText } from '@universe-editor/workbench-ui'
import {
  IAcpSessionService,
  AcpForeignWorktreeError,
} from '../services/acp/session/acpSessionService.js'
import type { IAcpSession } from '../services/acp/session/acpSessionModel.js'
import { IAcpAgentRegistry, agentIconId } from '../services/acp/acpAgentRegistry.js'
import { IAcpChatWidgetService } from '../services/acp/session/acpChatWidgetService.js'
import {
  isSessionForkBlocked,
  isWorkingSessionStatus,
} from '../services/acp/session/acpSessionStatus.js'
import {
  collectSideTaskDescendants,
  directSideTaskChildren,
  IAcpSessionHistoryService,
  isForeignWorkspaceSession,
  sideTaskParentOf,
} from '../services/acp/session/acpSessionHistory.js'
import { confirmSideTaskRemoval, deleteSideTasks } from '../services/acp/session/sideTaskRemoval.js'
import {
  confirmSessionRemoval,
  deleteSessionPlan,
  planSessionRemoval,
} from '../services/acp/session/sessionRemoval.js'
import { AcpSessionEditorInput } from '../services/acp/session/acpSessionEditorInput.js'
import { AcpPromptReplaceInbox } from '../services/acp/session/acpPromptReplaceInbox.js'
import { IAcpMessageAttachmentStore } from '../services/acp/session/acpMessageAttachmentStore.js'
import { IAcpSessionAutoRenameService } from '../services/acp/session/acpSessionAutoRenameService.js'
import { resolveLiveSessionTitle } from '../services/acp/session/acpSessionTitle.js'
import { ISessionSwitcherService, type SessionSummary } from '../../shared/ipc/sessionSwitcher.js'
import {
  ISubProjectService,
  type SubProjectScope,
} from '../services/acp/session/acpSubProjectService.js'
import {
  authorityForFolder,
  IAcpLastSessionCwdService,
  rememberedCwdForWindow,
  rememberedCwdUri,
} from '../services/acp/session/acpLastSessionCwdService.js'
import {
  ACP_CHAT_CARD_GROUP,
  ACP_CHAT_DANGER_GROUP,
  ACP_CHAT_SESSION_GROUP,
  ACP_CHAT_SWITCH_GROUP,
  ACP_SCOPED_KEY_WEIGHT,
  ACP_SESSION_EDITOR_ACTIVE_WHEN,
  CATEGORY,
  formatMarkdownBlockquote,
  menuSessionArg,
  readChatSelectionText,
  resolveNavWidget,
  resolveSessionTargetId,
  resolveSessionWidget,
  sessionDirectoryName,
} from './_agentShared.js'
import {
  findSessionEditor,
  revealSessionEditorTab,
} from '../services/acp/session/revealSessionEditorTab.js'
import { reviveUri, type ITargetArg } from './fileActionsCommon.js'
import { computeInitialSelectionIndex } from '../services/quickInput/quickNavigateSelection.js'
import {
  invocationOpenTarget,
  resolveQuickPickOpenTarget,
  type OpenTarget,
} from '../services/editor/openTarget.js'
import { IWindowFocusService } from '../services/windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../services/windows/auxiliaryEditorWindowService.js'
import { relativeTime } from '../relativeTime.js'

export class NewAgentSessionAction extends Action2 {
  static readonly ID = 'workbench.action.agent.newSession'
  constructor() {
    super({
      id: NewAgentSessionAction.ID,
      icon: 'sparkle',
      title: localize2('action.agent.newSession', 'New Agent Session'),
      keybinding: { primary: 'ctrl+alt+n' },
      category: CATEGORY,
      menu: [{ id: MenuId.AcpChatContext, group: ACP_CHAT_SESSION_GROUP, order: 1 }],
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    const sessions = accessor.get(IAcpSessionService)
    const registry = accessor.get(IAcpAgentRegistry)
    const open = createdSessionOpenServicesFrom(accessor)
    const target = invocationOpenTarget()
    const session = await sessions.createSession(registry.defaultAgentId())
    await openCreatedSession(open, session, target)
  }
}

export class NewAgentSessionInCurrentEditorAction extends Action2 {
  static readonly ID = 'workbench.action.agent.newSessionInCurrentEditor'
  constructor() {
    super({
      id: NewAgentSessionInCurrentEditorAction.ID,
      title: localize2(
        'action.agent.newSessionInCurrentEditor',
        'New Agent Session in Current Editor',
      ),
      category: CATEGORY,
      icon: 'add',
      menu: [
        {
          id: MenuId.EditorTitle,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}'`,
          group: 'navigation',
          order: 0,
        },
        {
          id: MenuId.AcpChatContext,
          group: ACP_CHAT_SESSION_GROUP,
          order: 1.5,
        },
      ],
      f1: true,
    })
  }

  override async run(
    accessor: ServicesAccessor,
    arg?: { groupId?: unknown; sessionId?: unknown },
  ): Promise<void> {
    const sessions = accessor.get(IAcpSessionService)
    const registry = accessor.get(IAcpAgentRegistry)
    const groups = accessor.get(IEditorGroupsService)
    const history = accessor.get(IAcpSessionHistoryService)
    const inst = accessor.get(IInstantiationService)

    const group = resolveEditorGroup(arg, groups)
    if (!group) return
    const current = resolveTargetSessionEditor(arg, group) ?? group.activeEditor
    const agentId = resolveSessionEditorAgentId(current, sessions) ?? registry.defaultAgentId()
    const cwd = resolveSessionEditorCwd(current, sessions, history)

    const session = await sessions.createSession(agentId, cwd !== undefined ? { cwd } : undefined)
    const nextInput = inst.createInstance(
      AcpSessionEditorInput,
      session.id,
      session.agentId,
      undefined,
    )

    // Open the new session as its own tab right after the current one, keeping
    // the existing session open. `openSessionEditorInGroup` drives the group
    // model directly, so a locked group still accepts the new tab (the lock only
    // guards lock-aware routing, which the createSession side effect below hits).
    const index = current instanceof AcpSessionEditorInput ? group.indexOf(current) : -1
    openSessionEditorInGroup(group, nextInput, index >= 0 ? index + 1 : undefined)
    closeDuplicateSessionEditors(groups, group, session.id)
    // createSession's side effect (AgentsActiveSessionSyncContribution's
    // activeSession autorun) opens the new session through IEditorService, whose
    // lock-aware routing hands a fresh editor to a different unlocked group and
    // activates it. Re-assert this group as active so focus stays where the user
    // clicked "new session".
    groups.activateGroup(group)
  }
}

/** Sentinel id for the trailing "Choose Folder…" entry in the scope picker. */
const CHOOSE_FOLDER_PICK_ID = '__chooseFolder__'

export interface CreatedSessionOpenServices {
  readonly editor: IEditorService
  readonly inst: IInstantiationService
  readonly groups: IEditorGroupsService
  readonly auxWindows: IAuxiliaryEditorWindowService
}

/** Snapshot the services synchronously — call before any await in an action. */
export function createdSessionOpenServicesFrom(
  accessor: ServicesAccessor,
): CreatedSessionOpenServices {
  return {
    editor: accessor.get(IEditorService),
    inst: accessor.get(IInstantiationService),
    groups: accessor.get(IEditorGroupsService),
    auxWindows: accessor.get(IAuxiliaryEditorWindowService),
  }
}

/**
 * Land a freshly created/forked session where the user's gesture asked: the
 * right split, a new auxiliary window (falls back in-window when the window
 * cannot take it), or a plain tab. Services are passed in — never the accessor
 * — because callers reach this point after awaiting createSession.
 */
export async function openCreatedSession(
  s: CreatedSessionOpenServices,
  session: { id: string; agentId: string | undefined },
  target: OpenTarget,
): Promise<void> {
  if (target === 'side') {
    openSessionInRightSplit(s.groups, s.inst, session)
    return
  }
  if (target === 'newWindow') {
    if (await openSessionInNewWindow(s.groups, s.inst, s.auxWindows, session)) return
  }
  s.editor.openEditor(
    s.inst.createInstance(AcpSessionEditorInput, session.id, session.agentId, undefined),
  )
}

/**
 * Resolve the folder a `New Agent Session Here` should root at. The Explorer
 * context menu precomputes `parent` (a directory → itself, a file → its parent),
 * so that is authoritative when present; the fallback handles palette / keybinding
 * invocations that only carry a bare resource.
 */
function resolveFolderTarget(args: unknown[]): URI | null {
  const arg = args[0] as ITargetArg | undefined
  const parent = reviveUri(arg?.parent ?? null)
  if (parent) return parent
  const target = reviveUri(arg?.target ?? arg?.resource ?? null)
  if (!target) return null
  return arg?.isDirectory ? target : URI.joinPath(target, '..')
}

function subProjectSourceDescription(source: SubProjectScope['source']): string | undefined {
  switch (source) {
    case 'detected':
      return localize('agent.scope.detected', 'Detected project')
    case 'configured':
      return localize('agent.scope.configured', 'Configured project')
    case 'workspace':
      return undefined
  }
}

/**
 * True when `cwd` cannot run as a live session in this window: it lies outside
 * the open folder, or on a different host. Same verdict the resume guards and
 * the session list use, so creating a session here anyway would leave a
 * half-usable session — working until restart, then read-only as "foreign".
 */
function isForeignSessionCwd(
  cwd: string,
  authority: string | undefined,
  workspace: IWorkspaceService,
  uriIdentity: IUriIdentityService,
): boolean {
  const folder = workspace.current?.folder
  return isForeignWorkspaceSession(
    { cwd, ...(authority !== undefined ? { authority } : {}) },
    folder?.fsPath,
    authorityForFolder(folder),
    uriIdentity,
  )
}

/**
 * New Agent Session Here — creates a session rooted at the folder chosen in the
 * Explorer context menu (a file resolves to its parent). Pins the session cwd
 * (and remote authority) to that folder so a sub-project chat never leaks up to
 * the workspace root.
 */
export class NewAgentSessionInFolderAction extends Action2 {
  static readonly ID = 'workbench.action.agent.newSessionInFolder'
  constructor() {
    super({
      id: NewAgentSessionInFolderAction.ID,
      title: localize2('action.agent.newSessionInFolder', 'New Agent Session Here'),
      category: CATEGORY,
    })
  }
  override async run(accessor: ServicesAccessor, ...args: unknown[]): Promise<void> {
    const sessions = accessor.get(IAcpSessionService)
    const registry = accessor.get(IAcpAgentRegistry)
    const open = createdSessionOpenServicesFrom(accessor)
    const target = invocationOpenTarget()

    const folder = resolveFolderTarget(args)
    if (!folder) return
    const session = await sessions.createSession(registry.defaultAgentId(), {
      cwd: folder.fsPath,
      ...(folder.authority ? { authority: folder.authority } : {}),
    })
    await openCreatedSession(open, session, target)
  }
}

/**
 * New Agent Session in… — the scope picker. Lists the workspace root plus every
 * configured / detected sub-project (via ISubProjectService), and a trailing
 * "Choose Folder…" that opens the OS folder dialog, then creates the session in
 * the chosen cwd.
 */
export class NewAgentSessionWithScopeAction extends Action2 {
  static readonly ID = 'workbench.action.agent.newSessionWithScope'
  constructor() {
    super({
      id: NewAgentSessionWithScopeAction.ID,
      title: localize2('action.agent.newSessionWithScope', 'New Agent Session in…'),
      category: CATEGORY,
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    const sessions = accessor.get(IAcpSessionService)
    const registry = accessor.get(IAcpAgentRegistry)
    const subProjects = accessor.get(ISubProjectService)
    const quickInput = accessor.get(IQuickInputService)
    const fileDialog = accessor.get(IFileDialogService)
    const editor = accessor.get(IEditorService)
    const inst = accessor.get(IInstantiationService)
    const notification = accessor.get(INotificationService)
    const lastSessionCwd = accessor.get(IAcpLastSessionCwdService)
    const workspace = accessor.get(IWorkspaceService)
    const uriIdentity = accessor.get(IUriIdentityService)
    const groups = accessor.get(IEditorGroupsService)
    const auxWindows = accessor.get(IAuxiliaryEditorWindowService)
    const dialog = accessor.get(IDialogService)
    const windows = accessor.get(IWindowsService)
    // Mutable out-param: the quick pick writes the modifier state at acceptance.
    const keyMods = { ctrl: false, alt: false }

    try {
      const scopes = await subProjects.getScopes()
      const items: IQuickPickItem[] = scopes.map((scope) => {
        const description = subProjectSourceDescription(scope.source)
        return {
          id: scope.cwd,
          label: scope.label,
          ...(description !== undefined ? { description } : {}),
        }
      })
      items.push({
        id: CHOOSE_FOLDER_PICK_ID,
        label: localize('agent.newSessionWithScope.chooseFolder', 'Choose Folder…'),
      })
      const picked = await quickInput.pick(items, {
        placeholder: localize(
          'agent.newSessionWithScope.placeholder',
          'Select a working directory for the new session',
        ),
        keyMods,
      })
      if (!picked) return

      let target: { cwd: string; authority?: string }
      if (picked.id === CHOOSE_FOLDER_PICK_ID) {
        const defaultUri = rememberedSessionCwdUri(lastSessionCwd, workspace, uriIdentity)
        const folder = (
          await fileDialog.showOpenDialog({
            title: localize(
              'agent.newSessionWithScope.dialogTitle',
              'Choose Agent Working Directory',
            ),
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            ...(defaultUri !== undefined ? { defaultUri } : {}),
          })
        )?.[0]
        if (!folder) return
        target = {
          cwd: folder.fsPath,
          ...(folder.authority ? { authority: folder.authority } : {}),
        }
      } else {
        const scope = scopes.find((s) => s.cwd === picked.id)
        if (!scope) return
        target = { cwd: scope.cwd, ...(scope.authority ? { authority: scope.authority } : {}) }
      }

      if (isForeignSessionCwd(target.cwd, target.authority, workspace, uriIdentity)) {
        // Creating here would produce a session this window cannot resume live
        // after a restart (the split-brain guard classifies it as a foreign
        // worktree), so route the user to a window rooted at the chosen folder.
        const { confirmed } = await dialog.confirm({
          message: localize(
            'agent.newSessionWithScope.foreignFolder.message',
            'The selected folder is outside the current workspace.',
          ),
          detail: localize(
            'agent.newSessionWithScope.foreignFolder.detail',
            'Agent sessions run in a window rooted at their working directory. Open "{folder}" in a new window and create the session there?',
            { folder: target.cwd },
          ),
          primaryButton: localize(
            'agent.newSessionWithScope.foreignFolder.open',
            'Open in New Window',
          ),
          cancelButton: localize('agent.newSessionWithScope.foreignFolder.cancel', 'Cancel'),
          type: 'info',
        })
        if (!confirmed) return
        await windows.openWindow(fsPathToWorkspaceUri(target.cwd, target.authority), {
          newAgentSession: {
            agentId: registry.defaultAgentId(),
            cwd: target.cwd,
            ...(target.authority !== undefined ? { authority: target.authority } : {}),
          },
        })
        return
      }

      const session = await sessions.createSession(registry.defaultAgentId(), target)
      await openCreatedSession(
        { editor, inst, groups, auxWindows },
        session,
        resolveQuickPickOpenTarget(keyMods),
      )
    } catch (err) {
      notification.notify({
        severity: Severity.Error,
        message: localize(
          'agent.newSessionWithScope.failed',
          'Could not create the agent session: {message}',
          { message: (err as Error).message },
        ),
      })
    }
  }
}

export class CancelAgentTurnAction extends Action2 {
  static readonly ID = 'workbench.action.agent.cancelTurn'
  constructor() {
    super({
      id: CancelAgentTurnAction.ID,
      title: localize2('action.agent.cancelTurn', 'Cancel Agent Turn'),
      category: CATEGORY,
      // Two bindings, one command: Ctrl+Shift+Esc works from anywhere; Shift+Esc
      // is scoped to the focused chat of a running session. Bare Esc used to be
      // the scoped binding but was too easy to hit by accident (it also doubles
      // as the popover / find-widget dismiss key), so it moved to Shift+Esc —
      // which nothing else claims, hence no popover/find exclusions needed.
      keybinding: [
        { primary: 'ctrl+shift+escape' },
        {
          primary: 'shift+escape',
          when: 'acpChatFocused && acpChatTurnRunning',
          weight: ACP_SCOPED_KEY_WEIGHT,
        },
      ],
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    const session = accessor.get(IAcpSessionService).activeSession.get()
    if (session) await session.cancelTurn()
  }
}

export class OpenAgentViewAction extends Action2 {
  static readonly ID = 'workbench.action.agent.openView'
  constructor() {
    super({
      id: OpenAgentViewAction.ID,
      title: localize2('action.agent.openView', 'Open Sessions View'),
      category: CATEGORY,
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    await accessor
      .get(ILayoutService)
      .focusView('workbench.view.sessions.main', { source: 'command' })
  }
}

export class FocusAgentInputAction extends Action2 {
  static readonly ID = 'workbench.action.agent.focusInput'
  constructor() {
    super({
      id: FocusAgentInputAction.ID,
      title: localize2('action.agent.focusInput', 'Focus Agent Input'),
      category: CATEGORY,
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    resolveNavWidget(accessor)?.focusInput()
  }
}

export class FocusAgentTimelineAction extends Action2 {
  static readonly ID = 'workbench.action.agent.focusTimeline'
  constructor() {
    super({
      id: FocusAgentTimelineAction.ID,
      title: localize2('action.agent.focusTimeline', 'Focus Agent Timeline'),
      category: CATEGORY,
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    resolveNavWidget(accessor)?.focusTimeline()
  }
}

export class ToggleAgentFocusAction extends Action2 {
  static readonly ID = 'workbench.action.agent.toggleFocus'
  constructor() {
    super({
      id: ToggleAgentFocusAction.ID,
      title: localize2('action.agent.toggleFocus', 'Toggle Focus Between Agent Input and Timeline'),
      category: CATEGORY,
      keybinding: { primary: 'ctrl+alt+i' },
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const promptInputFocused =
      accessor.get(IContextKeyService).get('acpPromptInputFocused') === true
    if (promptInputFocused) {
      // 输入框实际所在的分屏可能与活动编辑器不同。
      const target =
        accessor.get(IAcpChatWidgetService).lastFocusedWidget ?? resolveNavWidget(accessor)
      // 列表正停在底部时，顺带把最后一条消息的顶部对齐到视口顶部——
      // 切过去的目的是从头阅读最新回复，否则还要手动向上滚几页。
      target?.focusTimeline({ revealLastItem: true })
      return
    }
    resolveNavWidget(accessor)?.focusInput()
  }
}

export class SelectAgentAction extends Action2 {
  static readonly ID = 'workbench.action.agent.selectAgent'
  constructor() {
    super({
      id: SelectAgentAction.ID,
      icon: 'list-view',
      title: localize2('action.agent.selectAgent', 'Choose Agent…'),
      category: CATEGORY,
      menu: [{ id: MenuId.AcpChatContext, group: ACP_CHAT_SESSION_GROUP, order: 2 }],
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    // Resolve every service up-front: the accessor is only valid during this
    // synchronous frame, so reaching for it after an `await` (the health probe
    // or the quick pick below) throws "service accessor is only valid …".
    const registry = accessor.get(IAcpAgentRegistry)
    const quickInput = accessor.get(IQuickInputService)
    const agents = registry.list()
    const healths = await Promise.all(agents.map((a) => registry.health(a.id)))
    const items: IQuickPickItem[] = agents.map((d, i) => {
      const available = healths[i]?.available ?? false
      return {
        id: d.id,
        label: d.name,
        iconId: agentIconId(d.id, d.icon),
        description: d.command,
        ...(available
          ? {}
          : {
              detail: localize(
                'agent.selectAgent.unavailable',
                'Not installed (command not found in PATH)',
              ),
            }),
      }
    })
    const picked = await quickInput.pick(items, {
      placeholder: localize('agent.selectAgent.placeholder', 'Select default ACP agent'),
    })
    if (!picked) return
    // Only switch the default agent; creating a session is the `+` button's job.
    registry.setDefaultAgentId(picked.id)
  }
}

// ---------------------------------------------------------------------------
// Resume / clear session history (Stage 10).
//
// History is anchored on the agent's own session id and stamped with the
// workspace cwd at creation time. ResumeAgentSessionAction is a thin shim
// over `IAcpSessionService.resumeSession`: the service handles the agent
// capability gate, session/load round-trip, and rollback on failure. The
// action just renders the picker and opens the Sessions view on success.
// ---------------------------------------------------------------------------

export class ResumeAgentSessionAction extends Action2 {
  static readonly ID = 'workbench.action.agent.resumeSession'
  constructor() {
    super({
      id: ResumeAgentSessionAction.ID,
      title: localize2('action.agent.resumeSession', 'Resume Agent Session…'),
      keybinding: { primary: 'ctrl+shift+h' },
      category: CATEGORY,
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    const history = accessor.get(IAcpSessionHistoryService)
    const sessions = accessor.get(IAcpSessionService)
    const quickInput = accessor.get(IQuickInputService)
    const notification = accessor.get(INotificationService)
    const groups = accessor.get(IEditorGroupsService)
    const inst = accessor.get(IInstantiationService)
    const workspace = accessor.get(IWorkspaceService)
    const uriIdentity = accessor.get(IUriIdentityService)
    const windowFocus = accessor.get(IWindowFocusService)
    const auxWindows = accessor.get(IAuxiliaryEditorWindowService)
    // Mutable out-param: the quick pick writes the modifier state at acceptance.
    const keyMods = { ctrl: false, alt: false }

    // Side tasks stay out of the picker: they are reachable only from their
    // parent's side-task popover, same as the Sessions view (SessionListBody).
    const entries = history.list().filter((e) => e.sideTaskOf === undefined)
    if (entries.length === 0) {
      notification.notify({
        severity: Severity.Info,
        message: localize('agent.history.empty', 'No previous agent sessions.'),
      })
      return
    }

    const items: IQuickPickItem[] = entries.map((e) => {
      const directoryName = sessionDirectoryName(e.cwd)
      return {
        id: e.id,
        label: e.title,
        ...(directoryName !== undefined ? { description: directoryName } : {}),
        iconId: agentIconId(e.agentId),
        detail: e.cwd
          ? localize('agent.history.detail', '{time} · {cwd}', {
              time: relativeTime(e.lastUsedAt),
              cwd: e.cwd,
            })
          : relativeTime(e.lastUsedAt),
      }
    })

    const picked = await quickInput.pick(items, {
      placeholder: localize('agent.resumeSession.placeholder', 'Resume previous agent session'),
      keyMods,
    })
    if (!picked || !picked.id) return
    const openTarget = resolveQuickPickOpenTarget(keyMods)

    // A session whose cwd differs from the open folder — or that ran on a different
    // host (authority) — must not be resumed live: that would spawn the agent
    // against a sibling worktree (or another machine) behind this window's UI
    // (split-brain). Mirror SessionListBody: open it as a read-only preview tab
    // (the editor resumes it via session/load read-only and lets the user activate
    // the owning worktree from there) instead of letting resumeSession throw an
    // AcpForeignWorktreeError into the empty catch below — which looked like the
    // pick did nothing at all.
    const entry = entries.find((e) => e.id === picked.id)
    const folder = workspace.current?.folder
    const currentCwd = folder?.fsPath
    const currentAuthority =
      folder && folder.scheme === REMOTE_SCHEME ? folder.authority || undefined : undefined
    if (entry && isForeignWorkspaceSession(entry, currentCwd, currentAuthority, uriIdentity)) {
      if (openTarget === 'side') {
        openSessionInRightSplit(groups, inst, entry)
        return
      }
      if (
        openTarget === 'newWindow' &&
        (await openSessionInNewWindow(groups, inst, auxWindows, entry))
      ) {
        return
      }
      revealSessionEditorTab(groups, inst, entry.id, entry, windowFocus)
      return
    }

    try {
      const session = await sessions.resumeSession(picked.id)
      if (openTarget === 'side') {
        openSessionInRightSplit(groups, inst, session)
        return
      }
      if (
        openTarget === 'newWindow' &&
        (await openSessionInNewWindow(groups, inst, auxWindows, session))
      ) {
        return
      }
      revealSessionEditorTab(groups, inst, session.id, session, windowFocus)
    } catch {
      // resumeSession publishes its own notification; nothing to do.
    }
  }
}

export class ClearAgentSessionHistoryAction extends Action2 {
  static readonly ID = 'workbench.action.agent.clearHistory'
  constructor() {
    super({
      id: ClearAgentSessionHistoryAction.ID,
      title: localize2('action.agent.clearHistory', 'Clear Agent Session History'),
      category: CATEGORY,
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    const history = accessor.get(IAcpSessionHistoryService)
    const messageAttachments = accessor.get(IAcpMessageAttachmentStore)
    const dialog = accessor.get(IDialogService)
    const notification = accessor.get(INotificationService)

    const count = history.list().length
    if (count === 0) {
      notification.notify({
        severity: Severity.Info,
        message: localize('agent.history.empty', 'No previous agent sessions.'),
      })
      return
    }

    const result = await dialog.confirm({
      type: 'warning',
      message: localize('agent.history.clear.confirm', 'Clear all {count} session entries?', {
        count,
      }),
      detail: localize(
        'agent.history.clear.detail',
        'This only removes the local history index. Conversations remain stored on the agent side until it prunes them.',
      ),
      primaryButton: localize('agent.history.clear.primary', 'Clear'),
    })
    if (!result.confirmed) return
    await messageAttachments.initialize().catch(() => {})
    history.clear()
    messageAttachments.clear()
    notification.notify({
      severity: Severity.Info,
      message: localize('agent.history.clear.done', 'Agent session history cleared.'),
    })
  }
}

export class RefreshAgentSessionsAction extends Action2 {
  static readonly ID = 'workbench.action.agent.refreshSessions'
  constructor() {
    super({
      id: RefreshAgentSessionsAction.ID,
      title: localize2('action.agent.refreshSessions', 'Refresh Agent Session List'),
      category: CATEGORY,
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    await accessor.get(IAcpSessionService).refreshSessions()
  }
}

interface SessionSwitchPickItem extends IQuickPickItem {
  readonly windowId: number
  readonly sessionId: string
  readonly status: string
}

export class SwitchSessionAction extends Action2 {
  static readonly ID = 'workbench.action.agent.switchSession'
  constructor() {
    super({
      id: SwitchSessionAction.ID,
      icon: 'history',
      title: localize2('action.agent.switchSession', 'Switch Session…'),
      category: CATEGORY,
      // `when` mirrors Ctrl+Tab, and is load-bearing: while the picker is up the
      // keybinding must stop resolving, or the global handler swallows the repeated
      // Alt+S that walks the list (it only lets Escape through) and the panel never
      // sees it. `runSwitchSession`'s in-flight guard covers the other re-entry
      // window — the round trip before the picker is up.
      keybinding: { primary: 'alt+s', when: '!quickInputVisible' },
      menu: [{ id: MenuId.AcpChatContext, group: ACP_CHAT_SWITCH_GROUP, order: 1 }],
      f1: true,
    })
  }

  override run(accessor: ServicesAccessor): Promise<void> {
    return runSwitchSession(accessor, false)
  }
}

export class SwitchSessionReverseAction extends Action2 {
  static readonly ID = 'workbench.action.agent.switchSessionReverse'
  constructor() {
    super({
      id: SwitchSessionReverseAction.ID,
      title: localize2('action.agent.switchSessionReverse', 'Switch to Previous Session…'),
      category: CATEGORY,
      keybinding: { primary: 'alt+shift+s', when: '!quickInputVisible' },
      f1: true,
    })
  }

  override run(accessor: ServicesAccessor): Promise<void> {
    return runSwitchSession(accessor, true)
  }
}

/**
 * Re-entry guard. The picker only mounts after `getAllSessions()` (an IPC round trip to
 * main, which fans out to every window), so during that window `quickInputVisible` is
 * still false and the keybinding still resolves: a held Alt tapping S twice would run
 * this again, and the second `pick()` overwrites `_currentOnHide`, stranding the first
 * promise forever and fanning the sessions out twice over.
 */
let switchSessionInFlight = false

/**
 * Quick-navigate gesture shared by both directions: the picker opens locked with the
 * row one step away from the current session highlighted, so tapping Alt+S and letting
 * go of Alt switches in one gesture. Repeating the trigger key (or Tab) walks the list;
 * Enter hands the field over for filtering.
 */
async function runSwitchSession(accessor: ServicesAccessor, reverse: boolean): Promise<void> {
  if (switchSessionInFlight) return
  switchSessionInFlight = true
  try {
    const switcher = accessor.get(ISessionSwitcherService)
    const quickInput = accessor.get(IQuickInputService)
    const dialogService = accessor.get(IDialogService)
    const activeSessionId = accessor.get(IAcpSessionService).activeSession.get()?.id
    const sessions = await switcher.getAllSessions()
    if (sessions.length === 0) return
    const items: SessionSwitchPickItem[] = sessions.map((s: SessionSummary) => ({
      id: `${s.windowId}.${s.sessionId}`,
      leadingLabel:
        s.workspaceName.length > 0
          ? s.workspaceName
          : localize('agent.switchSession.untitled', 'Untitled'),
      label: s.title,
      statusIconId: s.status,
      windowId: s.windowId,
      sessionId: s.sessionId,
      status: s.status,
    }))
    const targetById = new Map(items.map((item) => [item.id, item]))
    // A close round trip (or its confirm dialog) can outlive the picker's
    // locked state: if the user releases Alt while it is in flight, the release
    // must not reveal — and thereby re-resume — the session being closed.
    const closing = new Map<string, Promise<boolean>>()
    const closedIds = new Set<string>()
    // The current session only anchors the initial highlight. `initialSelectionIndex` is
    // the single source of it — a quick-navigate picker ignores `activeItemId` outright,
    // so passing one as well would just be a second, dead description of the same thing.
    const currentItemId = items.find((it) => it.sessionId === activeSessionId)?.id
    const pick = await quickInput.pick<SessionSwitchPickItem>(items, {
      placeholder: localize('agent.switchSession.placeholder', 'Switch to a session in any window'),
      quickNavigate: {
        modifier: 'alt',
        triggerKey: 's',
        initialSelectionIndex: computeInitialSelectionIndex(items, currentItemId, reverse),
      },
      onItemRemove: (item) => {
        const target = targetById.get(item.id)
        if (target === undefined) return false
        const pending = (async (): Promise<boolean> => {
          try {
            // Closing a working session cancels its turn and stops background
            // tasks, same as closing its tab — confirm first.
            if (isWorkingSessionStatus(target.status)) {
              const result = await dialogService.confirm({
                message: localize('agent.closeSession.confirmMessage', 'Close session "{title}"?', {
                  title: target.label,
                }),
                detail: localize(
                  'agent.closeSession.confirmDetail',
                  'The agent is still working. Closing the session stops it; its history is kept and can be resumed from the Sessions list.',
                ),
                primaryButton: localize('agent.closeSession.confirmOk', 'Close'),
                cancelButton: localize('agent.closeSession.confirmCancel', 'Cancel'),
                type: 'warning',
              })
              if (!result.confirmed) return false
            }
            const closed = await switcher.closeSession(target.windowId, target.sessionId)
            if (closed) closedIds.add(target.id)
            return closed
          } catch {
            return false
          } finally {
            closing.delete(target.id)
          }
        })()
        closing.set(target.id, pending)
        return pending
      },
    })
    if (!pick) return
    if (closedIds.has(pick.id)) return
    const pendingClose = closing.get(pick.id)
    // A failed/cancelled close keeps the row, so a release still opens it.
    if (pendingClose !== undefined && (await pendingClose)) return
    await switcher.reveal(pick.windowId, pick.sessionId)
  } finally {
    switchSessionInFlight = false
  }
}

/**
 * Rename the current (or a specified) session. Target resolution order:
 *  1. explicit `{ sessionId }` arg (session list button),
 *  2. the `{ resource }` arg from the editor tab context menu,
 *  3. the active AcpSessionEditorInput (editor focused),
 *  4. the active session (command palette).
 * Renders a QuickInput box prefilled with the current title.
 */
export class RenameAgentSessionAction extends Action2 {
  static readonly ID = 'workbench.action.agent.renameSession'
  constructor() {
    super({
      id: RenameAgentSessionAction.ID,
      icon: 'edit',
      title: localize2('action.agent.renameSession', 'Rename Agent Session…'),
      category: CATEGORY,
      menu: [
        { id: MenuId.AcpChatContext, group: ACP_CHAT_SESSION_GROUP, order: 3 },
        {
          id: MenuId.EditorTabContext,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}'`,
          group: '1_session',
          order: 1,
        },
      ],
      f1: true,
    })
  }
  override async run(
    accessor: ServicesAccessor,
    arg?: { sessionId?: unknown; resource?: unknown },
  ): Promise<void> {
    // Snapshot every service synchronously — the accessor is invalid after the
    // first await (the input box below).
    const sessions = accessor.get(IAcpSessionService)
    const history = accessor.get(IAcpSessionHistoryService)
    const quickInput = accessor.get(IQuickInputService)
    const editor = accessor.get(IEditorService)

    const sessionId = resolveSessionTargetId(arg, editor, sessions)
    if (sessionId === undefined) return

    const current = resolveLiveSessionTitle(history, sessions, sessionId)
    const next = await quickInput.input({
      value: current ?? '',
      prompt: localize('agent.rename.prompt', 'Enter a new title for this session'),
      validateInput: (v) =>
        v.trim().length === 0 ? localize('agent.rename.empty', 'Title cannot be empty') : undefined,
    })
    if (next === undefined) return
    const trimmed = next.trim()
    if (trimmed.length === 0 || trimmed === current) return
    sessions.renameSession(sessionId, trimmed)
  }
}

/**
 * Rename the current (or a specified) session by asking the session-title model
 * to summarize its recent conversation. Target resolution matches
 * {@link RenameAgentSessionAction}. Applies the generated title directly and
 * offers Edit / Undo in the notification.
 */
export class AutoRenameAgentSessionAction extends Action2 {
  static readonly ID = 'workbench.action.agent.autoRenameSession'
  constructor() {
    super({
      id: AutoRenameAgentSessionAction.ID,
      icon: 'sparkle',
      title: localize2('action.agent.autoRenameSession', 'Auto Rename Agent Session'),
      category: CATEGORY,
      menu: [
        { id: MenuId.AcpChatContext, group: ACP_CHAT_SESSION_GROUP, order: 3.5 },
        {
          id: MenuId.EditorTabContext,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}'`,
          group: '1_session',
          order: 1.5,
        },
      ],
      f1: true,
    })
  }
  override async run(
    accessor: ServicesAccessor,
    arg?: { sessionId?: unknown; resource?: unknown },
  ): Promise<void> {
    // Snapshot every service synchronously — the accessor is invalid after the
    // first await, and the notification actions run even later.
    const sessions = accessor.get(IAcpSessionService)
    const history = accessor.get(IAcpSessionHistoryService)
    const editor = accessor.get(IEditorService)
    const autoRename = accessor.get(IAcpSessionAutoRenameService)
    const quickInput = accessor.get(IQuickInputService)
    const notification = accessor.get(INotificationService)
    const commands = accessor.get(ICommandService)

    const sessionId = resolveSessionTargetId(arg, editor, sessions)
    if (sessionId === undefined) return

    const result = await autoRename.autoRename(sessionId)
    switch (result.kind) {
      case 'renamed': {
        const edit = () => {
          void (async () => {
            const current = resolveLiveSessionTitle(history, sessions, sessionId) ?? result.title
            const next = await quickInput.input({
              value: current,
              prompt: localize('agent.rename.prompt', 'Enter a new title for this session'),
              validateInput: (v) =>
                v.trim().length === 0
                  ? localize('agent.rename.empty', 'Title cannot be empty')
                  : undefined,
            })
            if (next === undefined) return
            const trimmed = next.trim()
            if (trimmed.length === 0 || trimmed === current) return
            sessions.renameSession(sessionId, trimmed)
          })()
        }
        const undo = () => {
          sessions.renameSession(sessionId, result.previousTitle)
        }
        notification.notify({
          severity: Severity.Info,
          message: localize('agent.autoRename.success', 'Renamed session to "{title}"', {
            title: result.title,
          }),
          actions: [
            { label: localize('agent.autoRename.edit', 'Edit'), run: edit },
            ...(result.previousTitle.length > 0
              ? [{ label: localize('agent.autoRename.undo', 'Undo'), run: undo }]
              : []),
          ],
        })
        return
      }
      case 'unchanged':
        notification.notify({
          severity: Severity.Info,
          message: localize(
            'agent.autoRename.unchanged',
            'Title already reflects the current topic: "{title}"',
            { title: result.title },
          ),
        })
        return
      case 'no-model':
        notification.notify({
          severity: Severity.Info,
          message: localize(
            'agent.autoRename.noModel',
            'No session title model is configured. Choose a model to auto-rename sessions from the conversation.',
          ),
          actions: [
            {
              label: localize('acp.sessionTitle.selectModel', 'Select Model'),
              run: () => {
                void commands.executeCommand('ai.sessionTitle.pickModel')
              },
            },
          ],
        })
        return
      case 'no-content':
        notification.notify({
          severity: Severity.Info,
          message: localize(
            'agent.autoRename.noContent',
            'This session has no conversation content to summarize yet.',
          ),
        })
        return
      case 'unavailable':
        notification.notify({
          severity: Severity.Warning,
          message: localize(
            'agent.autoRename.unavailable',
            'This session does not support auto rename.',
          ),
        })
        return
      case 'failed':
        notification.notify({
          severity: Severity.Warning,
          message: localize('agent.autoRename.failed', 'Auto rename failed. Please try again.'),
        })
        return
      case 'load-failed':
      case 'in-progress':
        return
    }
  }
}

/**
 * Reveal a session's transcript file in the OS file manager. Target resolution:
 *  1. explicit `{ sessionId }` arg (session list / chat-area context menu),
 *  2. the `{ resource }` arg from the editor tab context menu,
 *  3. the active AcpSessionEditorInput (editor focused),
 *  4. the active session (command palette).
 * The transcript path comes from the history entry; a session created during
 * this window's lifetime has none until the next hydrate sweep, so it is
 * resolved on demand via the owning agent's `session/list` before giving up.
 */
export class RevealAgentSessionInOSAction extends Action2 {
  static readonly ID = 'workbench.action.agent.revealSessionInOS'
  constructor() {
    super({
      id: RevealAgentSessionInOSAction.ID,
      icon: 'reveal',
      title: localize2(
        'action.agent.revealSessionInOS',
        'Reveal Session Transcript in File Manager',
      ),
      category: CATEGORY,
      menu: [
        {
          id: MenuId.AcpChatContext,
          group: ACP_CHAT_SESSION_GROUP,
          order: 4,
          // Match the session list's context menu label for the same action.
          title: localize2('acp.sessions.revealTranscript', 'Open Session Location'),
          // Menu-level approximation: hide under a remote workspace unless the
          // client can map it (WSL on Windows). The runtime re-checks against the
          // session's own authority — the two layers intentionally differ.
          when: '!isRemoteWorkspace || remoteRevealInOsSupported',
        },
        {
          id: MenuId.EditorTabContext,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}' && (!isRemoteWorkspace || remoteRevealInOsSupported)`,
          group: '1_session',
          order: 2,
          title: localize2('acp.sessions.revealTranscript', 'Open Session Location'),
        },
      ],
      f1: true,
    })
  }
  override async run(
    accessor: ServicesAccessor,
    arg?: { sessionId?: unknown; resource?: unknown },
  ): Promise<void> {
    // Snapshot every service synchronously — the accessor is invalid after the
    // first await (resolveTranscriptPath / showItemInFolder below).
    const sessions = accessor.get(IAcpSessionService)
    const history = accessor.get(IAcpSessionHistoryService)
    const editor = accessor.get(IEditorService)
    const host = accessor.get(IHostService)
    const notifications = accessor.get(INotificationService)
    const workspace = accessor.get(IWorkspaceService)
    const logger = accessor
      .get(ILoggerService)
      .createLogger({ id: 'acp.revealSession', name: 'ACP Reveal Session' })

    const sessionId = resolveSessionTargetId(arg, editor, sessions)
    if (sessionId === undefined) return

    // History rows are keyed by the agent-issued durable id; a live session
    // created in this window is addressed by its local id, so map it first.
    const durableId = durableSessionId(sessions, sessionId)

    const entry = history.get(durableId)
    const transcriptPath = await resolveSessionTranscriptPath(sessions, history, durableId)
    if (transcriptPath === undefined) {
      notifications.notify({
        severity: Severity.Info,
        message: localize(
          'agent.revealSession.noTranscript',
          'This session has no transcript file to reveal.',
        ),
      })
      return
    }

    // The session's own authority (where the agent spawned) is authoritative;
    // a live session whose history row hasn't hydrated yet falls back to the
    // current workspace's remote authority.
    const folder = workspace.current?.folder
    const authority =
      entry?.authority ??
      (folder && folder.scheme === REMOTE_SCHEME ? folder.authority || undefined : undefined)

    // Local session: reveal the native path as-is.
    if (authority === undefined) {
      await host.showItemInFolder(transcriptPath)
      return
    }

    // Remote session: only a WSL remote viewed from a Windows client maps to a
    // local `\\wsl$\` UNC path; anything else has no local file manager entry.
    if (isWslAuthority(authority) && host.platform === 'win32') {
      const unc = wslUncPath(authority, transcriptPath)
      if (unc !== undefined) {
        await host.showItemInFolder(unc)
        return
      }
      logger.warn(`[acp] reveal: malformed WSL authority '${authority}'`)
    }

    logger.debug(
      `[acp] reveal: remote transcript not revealable (authority='${authority}', platform='${host.platform}')`,
    )
    notifications.notify({
      severity: Severity.Info,
      message: localize(
        'action.openContainingFolder.remoteNotSupported',
        'The file is on a remote host and cannot be opened in the local file manager.',
      ),
    })
  }
}

/**
 * Copy a session's transcript file path to the clipboard. Target resolution and
 * path lookup are identical to {@link RevealAgentSessionInOSAction}: explicit
 * `{ sessionId }` arg (session list / chat-area context menu), the editor-tab
 * `{ resource }` arg, the active session editor, else the active session.
 *
 * Unlike reveal, the payload is the path exactly as the agent reported it — no
 * platform/authority mapping. A remote session's path is meant to be pasted into
 * a remote shell or another editor, so the `\\wsl$\` translation reveal applies
 * would be actively wrong here; that is also why neither menu slot is gated on
 * the workspace being remote.
 */
export class CopyAgentSessionPathAction extends Action2 {
  static readonly ID = 'workbench.action.agent.copySessionPath'
  constructor() {
    super({
      id: CopyAgentSessionPathAction.ID,
      icon: 'copy',
      title: localize2('action.agent.copySessionPath', 'Copy Session Transcript Path'),
      category: CATEGORY,
      menu: [
        {
          id: MenuId.AcpChatContext,
          group: ACP_CHAT_SESSION_GROUP,
          order: 5,
          // Match the session list's context menu label for the same action.
          title: localize2('acp.sessions.copyTranscriptPath', 'Copy Session File Path'),
        },
        {
          id: MenuId.EditorTabContext,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}'`,
          group: '1_session',
          order: 3,
          title: localize2('acp.sessions.copyTranscriptPath', 'Copy Session File Path'),
        },
      ],
      f1: true,
    })
  }
  override async run(
    accessor: ServicesAccessor,
    arg?: { sessionId?: unknown; resource?: unknown },
  ): Promise<void> {
    // Snapshot every service synchronously — the accessor is invalid after the
    // first await (the on-demand transcript lookup and the clipboard write).
    // No IHostService / IWorkspaceService / ILoggerService: this command never
    // touches the local file manager, which is the whole point of its remote
    // behaviour.
    const sessions = accessor.get(IAcpSessionService)
    const history = accessor.get(IAcpSessionHistoryService)
    const editor = accessor.get(IEditorService)
    const notifications = accessor.get(INotificationService)

    const sessionId = resolveSessionTargetId(arg, editor, sessions)
    if (sessionId === undefined) return

    // History rows are keyed by the agent-issued durable id; a live session
    // created in this window is addressed by its local id, so map it first.
    const durableId = durableSessionId(sessions, sessionId)

    const transcriptPath = await resolveSessionTranscriptPath(sessions, history, durableId)
    if (transcriptPath === undefined) {
      // The clipboard is deliberately left untouched — clearing it on a failed
      // lookup would silently destroy whatever the user copied before.
      notifications.notify({
        severity: Severity.Info,
        message: localize(
          'agent.copySessionPath.noTranscript',
          'This session has no transcript file to copy.',
        ),
      })
      return
    }

    await writeClipboardText(transcriptPath)
  }
}

/**
 * Shared base for the session flag actions (archive / pin). Target resolution
 * goes through the same priority chain as the other session commands, so the
 * list row (`{ sessionId }`), the session tab (`{ resource }`) and the command
 * palette (active session editor or active session) all work. The flag write is
 * a pure history-layer marker — it never touches the live session.
 *
 * History rows are keyed by the agent-issued durable id while a fresh session is
 * still addressed by its local uuid, so the target must be mapped before the
 * write; otherwise pin/archive on a new session would silently no-op.
 */
abstract class BaseSessionFlagAction extends Action2 {
  override run(
    accessor: ServicesAccessor,
    arg?: { sessionId?: unknown; resource?: unknown },
  ): void {
    const sessions = accessor.get(IAcpSessionService)
    const history = accessor.get(IAcpSessionHistoryService)
    const editor = accessor.get(IEditorService)
    const sessionId = resolveSessionTargetId(arg, editor, sessions)
    if (sessionId === undefined) return
    const durableId = durableSessionId(sessions, sessionId)
    this.applyFlag(history, durableId)
    this.notifyFlagged(accessor, history, sessions, sessionId, durableId)
  }
  protected abstract applyFlag(history: IAcpSessionHistoryService, sessionId: string): void
  protected notifyFlagged(
    _accessor: ServicesAccessor,
    _history: IAcpSessionHistoryService,
    _sessions: IAcpSessionService,
    _sessionId: string,
    _durableId: string,
  ): void {}
}

/** Archive/unarchive share the Undo notification; pin/unpin stay silent. */
abstract class BaseArchiveFlagAction extends BaseSessionFlagAction {
  protected abstract readonly archived: boolean
  protected abstract describeNotification(title: string | undefined): string

  protected override applyFlag(history: IAcpSessionHistoryService, sessionId: string): void {
    history.setHistoryArchived(sessionId, this.archived)
  }

  protected override notifyFlagged(
    accessor: ServicesAccessor,
    history: IAcpSessionHistoryService,
    sessions: IAcpSessionService,
    sessionId: string,
    durableId: string,
  ): void {
    const notification = accessor.get(INotificationService)
    const title = resolveLiveSessionTitle(history, sessions, sessionId)
    notification.notify({
      severity: Severity.Info,
      message: this.describeNotification(title),
      actions: [
        {
          label: localize('agent.archive.undo', 'Undo'),
          run: () => history.setHistoryArchived(durableId, !this.archived),
        },
      ],
    })
  }
}

export class ArchiveAgentSessionAction extends BaseArchiveFlagAction {
  static readonly ID = 'workbench.action.agent.archiveSession'
  constructor() {
    super({
      id: ArchiveAgentSessionAction.ID,
      icon: 'archive',
      title: localize2('action.agent.archiveSession', 'Archive Agent Session'),
      category: CATEGORY,
      menu: [
        {
          id: MenuId.EditorTabContext,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}' && !acpSessionArchived`,
          group: '1_session',
          order: 0.5,
          title: localize2('acp.sessions.archiveMenu', 'Archive Session'),
        },
      ],
      f1: true,
    })
  }
  protected override readonly archived = true
  protected override describeNotification(title: string | undefined): string {
    return title !== undefined && title.length > 0
      ? localize('agent.archive.archived', 'Archived session "{title}"', { title })
      : localize('agent.archive.archivedNoTitle', 'Session archived')
  }
}

export class UnarchiveAgentSessionAction extends BaseArchiveFlagAction {
  static readonly ID = 'workbench.action.agent.unarchiveSession'
  constructor() {
    super({
      id: UnarchiveAgentSessionAction.ID,
      icon: 'archive-restore',
      title: localize2('action.agent.unarchiveSession', 'Unarchive Agent Session'),
      category: CATEGORY,
      menu: [
        {
          id: MenuId.EditorTabContext,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}' && acpSessionArchived`,
          group: '1_session',
          order: 0.5,
          title: localize2('acp.sessions.unarchiveMenu', 'Unarchive Session'),
        },
      ],
      f1: true,
    })
  }
  protected override readonly archived = false
  protected override describeNotification(title: string | undefined): string {
    return title !== undefined && title.length > 0
      ? localize('agent.archive.unarchived', 'Unarchived session "{title}"', { title })
      : localize('agent.archive.unarchivedNoTitle', 'Session unarchived')
  }
}

export class PinAgentSessionAction extends BaseSessionFlagAction {
  static readonly ID = 'workbench.action.agent.pinSession'
  constructor() {
    super({
      id: PinAgentSessionAction.ID,
      icon: 'pin',
      title: localize2('action.agent.pinSession', 'Pin Agent Session'),
      category: CATEGORY,
      menu: [
        {
          id: MenuId.EditorTabContext,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}' && !acpSessionPinned`,
          group: '1_session',
          order: 0,
          title: localize2('acp.sessions.pinMenu', 'Pin Session'),
        },
      ],
      f1: true,
    })
  }
  protected override applyFlag(history: IAcpSessionHistoryService, sessionId: string): void {
    history.setHistoryPinned(sessionId, true)
  }
}

export class UnpinAgentSessionAction extends BaseSessionFlagAction {
  static readonly ID = 'workbench.action.agent.unpinSession'
  constructor() {
    super({
      id: UnpinAgentSessionAction.ID,
      icon: 'pin-off',
      title: localize2('action.agent.unpinSession', 'Unpin Agent Session'),
      category: CATEGORY,
      menu: [
        {
          id: MenuId.EditorTabContext,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}' && acpSessionPinned`,
          group: '1_session',
          order: 0,
          title: localize2('acp.sessions.unpinMenu', 'Unpin Session'),
        },
      ],
      f1: true,
    })
  }
  protected override applyFlag(history: IAcpSessionHistoryService, sessionId: string): void {
    history.setHistoryPinned(sessionId, false)
  }
}

/**
 * Delete a session (and, when it has any, its whole side-task subtree).
 *
 * Targets: the session tab's `{ resource }`, the chat context menu's
 * `{ sessionId }`, or the active session editor / active session from the
 * command palette. The destructive payload is agent-side, so the confirmation
 * honors `acp.sessions.confirmDelete` and its "Don't ask again" checkbox.
 *
 * `f1: false` + an explicit CommandPalette row (instead of `f1: true`): a
 * precondition would also AND into the tab-context row, whose `when` is
 * evaluated in the clicked group's scoped context, not the root one — a
 * non-active session tab would silently lose its Delete row.
 */
export class DeleteAgentSessionAction extends Action2 {
  static readonly ID = 'workbench.action.agent.deleteSession'
  constructor() {
    super({
      id: DeleteAgentSessionAction.ID,
      icon: 'trash',
      title: localize2('action.agent.deleteSession', 'Delete Agent Session'),
      category: CATEGORY,
      f1: false,
      menu: [
        {
          id: MenuId.EditorTabContext,
          when: `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}'`,
          group: '9_danger',
          order: 1,
          title: localize2('acp.sessions.removeMenu', 'Delete Session'),
        },
        {
          id: MenuId.AcpChatContext,
          group: ACP_CHAT_DANGER_GROUP,
          order: 1,
          title: localize2('acp.sessions.removeMenu', 'Delete Session'),
        },
        { id: MenuId.CommandPalette, when: ACP_SESSION_EDITOR_ACTIVE_WHEN },
      ],
    })
  }

  override async run(
    accessor: ServicesAccessor,
    arg?: { sessionId?: unknown; resource?: unknown },
  ): Promise<void> {
    // Snapshot every service synchronously — the accessor dies at the first
    // await (the confirmation dialog is arbitrary).
    const sessions = accessor.get(IAcpSessionService)
    const history = accessor.get(IAcpSessionHistoryService)
    const editor = accessor.get(IEditorService)
    const groups = accessor.get(IEditorGroupsService)
    const dialog = accessor.get(IDialogService)
    const config = accessor.get(IConfigurationService)

    const sessionId = resolveSessionTargetId(arg, editor, sessions)
    if (sessionId === undefined) return

    // Snapshot the subtree now: the dialog can outlive the row/tab set.
    const plan = planSessionRemoval(sessions, history, sessionId)
    let confirmed: boolean
    try {
      confirmed = await confirmSessionRemoval(plan, dialog, config)
    } catch (err) {
      console.warn('[acp] delete confirmation failed', err)
      return
    }
    if (!confirmed) return

    await deleteSessionPlan(plan, sessions, history, groups)
  }
}

/** Start the folder picker at the remembered session cwd when it still
 *  belongs to this window (same host + inside the open folder). Delegates the
 *  gate to the shared `rememberedCwdForWindow` so it cannot drift from the
 *  facade's default-cwd decision. */
function rememberedSessionCwdUri(
  lastSessionCwd: IAcpLastSessionCwdService,
  workspace: IWorkspaceService,
  uriIdentity: IUriIdentityService,
): URI | undefined {
  const cwd = rememberedCwdForWindow(
    lastSessionCwd.lastCwd(),
    workspace.current?.folder,
    uriIdentity,
  )
  if (cwd === undefined) return undefined
  return rememberedCwdUri(cwd, authorityForFolder(workspace.current?.folder))
}

/**
 * Map a session id onto the agent-issued durable one. History rows and the
 * `sideTaskOf` links between them are keyed by the durable id, while a session
 * created in this window is addressed by its local uuid until the agent issues
 * one. Unknown or not-yet-connected ids pass through unchanged — a tab restored
 * from history is already addressed by its durable id.
 */
function durableSessionId(sessions: IAcpSessionService, sessionId: string): string {
  return sessions.getById(sessionId)?.sessionIdOnAgent.get() ?? sessionId
}

/**
 * The transcript file path for a session addressed by its *durable* id: the
 * history row's cached path when it has one, else one on-demand `session/list`
 * round-trip through the owning agent (a session created during this window's
 * lifetime has no cached path until the next hydrate sweep). `undefined` means
 * no path — never an empty string. Callers must pass already-snapshotted
 * services: this awaits, so it can never be handed a ServicesAccessor.
 */
async function resolveSessionTranscriptPath(
  sessions: IAcpSessionService,
  history: IAcpSessionHistoryService,
  durableId: string,
): Promise<string | undefined> {
  const cached = history.get(durableId)?.transcriptPath
  if (cached !== undefined && cached.length > 0) return cached
  const resolved = await sessions.resolveTranscriptPath(durableId)
  return resolved !== undefined && resolved.length > 0 ? resolved : undefined
}

function resolveEditorGroup(
  arg: { groupId?: unknown; sessionId?: unknown } | undefined,
  groups: IEditorGroupsService,
): IEditorGroup | undefined {
  const groupId = typeof arg?.groupId === 'number' ? arg.groupId : undefined
  if (groupId !== undefined) {
    // An explicit but stale group id is a no-op — never retarget the active group.
    return groups.getGroup(groupId)
  }
  const sessionId = typeof arg?.sessionId === 'string' ? arg.sessionId : undefined
  if (sessionId !== undefined) {
    for (const group of groups.groups) {
      if (
        group.editors.some(
          (editor) => editor instanceof AcpSessionEditorInput && editor.sessionId === sessionId,
        )
      ) {
        return group
      }
    }
  }
  return groups.openTargetGroup
}

function resolveTargetSessionEditor(
  arg: { sessionId?: unknown } | undefined,
  group: IEditorGroup,
): AcpSessionEditorInput | undefined {
  const sessionId = typeof arg?.sessionId === 'string' ? arg.sessionId : undefined
  if (sessionId === undefined) return undefined
  return group.editors.find(
    (editor): editor is AcpSessionEditorInput =>
      editor instanceof AcpSessionEditorInput && editor.sessionId === sessionId,
  )
}

function resolveSessionEditorAgentId(
  editor: IEditorGroup['activeEditor'],
  sessions: IAcpSessionService,
): string | undefined {
  if (editor instanceof AcpSessionEditorInput) {
    return editor.agentId ?? sessions.getById(editor.sessionId)?.agentId
  }
  return sessions.activeSession.get()?.agentId
}

/** Live session cwd first, history row (keyed by the durable agent id) as the
 *  fallback for a restored tab that is not live yet. Deliberately no
 *  activeSession fallback for non-session editors — unlike agentId, a plain
 *  file tab has no session cwd to inherit, so the new session keeps the
 *  workspace root. */
function resolveSessionEditorCwd(
  editor: IEditorGroup['activeEditor'],
  sessions: IAcpSessionService,
  history: IAcpSessionHistoryService,
): string | undefined {
  if (editor instanceof AcpSessionEditorInput) {
    const live = sessions.getById(editor.sessionId)
    const historyId = live?.sessionIdOnAgent.get() ?? editor.sessionId
    return live?.cwd ?? history.get(historyId)?.cwd
  }
  return undefined
}

function openSessionEditorInGroup(
  group: IEditorGroup,
  input: AcpSessionEditorInput,
  index: number | undefined,
): void {
  const existing = group.findEditor(input)
  if (existing !== undefined) {
    input.dispose()
    if (index !== undefined && group.indexOf(existing) !== index) {
      group.moveEditor(existing, index)
    }
    group.pinEditor(existing)
    group.setActive(existing)
    return
  }
  group.openEditor(input, {
    activate: true,
    pinned: true,
    ...(index !== undefined ? { index } : {}),
  })
}

function closeDuplicateSessionEditors(
  groups: IEditorGroupsService,
  targetGroup: IEditorGroup,
  sessionId: string,
): void {
  for (const group of groups.groups) {
    if (group === targetGroup) continue
    for (const editor of [...group.editors]) {
      if (editor instanceof AcpSessionEditorInput && editor.sessionId === sessionId) {
        group.closeEditor(editor)
      }
    }
  }
}

function openSessionInSplit(
  groups: IEditorGroupsService,
  inst: IInstantiationService,
  session: { id: string; agentId: string | undefined },
  direction: GroupDirection,
): IEditorGroup {
  const source = groups.activeGroup
  let target = groups.findGroup({ direction }, source) ?? source
  if (target === source) target = groups.addGroup(source, direction)
  groups.activateGroup(target)
  const input = inst.createInstance(AcpSessionEditorInput, session.id, session.agentId, undefined)
  openSessionEditorInGroup(target, input, undefined)
  closeDuplicateSessionEditors(groups, target, session.id)
  return target
}

/**
 * Resolve a history row into an editor target. A resident session is used as-is
 * — it carries the id its tab was opened with, so re-opening hits the existing
 * tab instead of spawning a duplicate; otherwise the row's own (durable) id
 * stands in and the tab's resumer picks it up from history. `undefined` when the
 * row vanished between listing and acting on it.
 */
export function sessionRowTarget(
  sessions: IAcpSessionService,
  history: IAcpSessionHistoryService,
  id: string,
): { id: string; agentId: string | undefined } | undefined {
  const row = history.get(id)
  if (row === undefined) return undefined
  return sessions.getById(id) ?? { id: row.id, agentId: row.agentId }
}

/**
 * Open (or focus) a session chat in the editor group to the RIGHT of the active
 * one, creating the split when none exists. Shared by the side-task flows (the
 * ask-in-side-chat command, the parent chat's side-tasks popover, and the
 * open-side-task command).
 */
export function openSessionInRightSplit(
  groups: IEditorGroupsService,
  inst: IInstantiationService,
  session: { id: string; agentId: string | undefined },
): void {
  openSessionInSplit(groups, inst, session, GroupDirection.Right)
}

/**
 * Open (or move) a session chat into a NEW auxiliary editor window. Sessions are
 * a single global chat, so an already-open tab is moved rather than copied — a
 * second instance would attach the same agent session twice. After landing, any
 * duplicate the active-session sync contribution opened in the main window while
 * resume/create was in flight is closed. Returns false when the window could not
 * take the editor (the caller falls back to an in-window open).
 */
export async function openSessionInNewWindow(
  groups: IEditorGroupsService,
  inst: IInstantiationService,
  auxWindows: IAuxiliaryEditorWindowService,
  session: { id: string; agentId: string | undefined },
): Promise<boolean> {
  const found = findSessionEditor(groups, session.id)
  if (found) {
    const result = await auxWindows.openEditorInNewWindow(found.editor, {
      mode: 'move',
      source: found.group,
      preferOtherDisplayMaximized: true,
      reuseExisting: true,
    })
    if (!result.ok) return false
    closeDuplicateSessionEditors(groups, result.group ?? result.window.part.activeGroup, session.id)
    return true
  }

  const input = inst.createInstance(AcpSessionEditorInput, session.id, session.agentId, undefined)
  const result = await auxWindows.openEditorInNewWindow(input, {
    mode: 'open',
    preferOtherDisplayMaximized: true,
    reuseExisting: true,
  })
  if (!result.ok) {
    if (!input.isDisposed) input.dispose()
    return false
  }
  closeDuplicateSessionEditors(groups, result.group ?? result.window.part.activeGroup, session.id)
  return true
}

/**
 * Focus the session's existing tab wherever it already lives, and only fall back
 * to opening a split in `direction` when no tab exists. Used by the side task's
 * parent-session chip: the parent is almost always already open, and stealing it
 * into a fresh split would shuffle the user's layout on every click.
 */
export function revealSessionEditor(
  groups: IEditorGroupsService,
  inst: IInstantiationService,
  session: { id: string; agentId: string | undefined },
  direction: GroupDirection,
  windowFocus?: IWindowFocusService,
): void {
  const found = findSessionEditor(groups, session.id)
  if (found) {
    groups.activateGroup(found.group)
    found.group.setActive(found.editor)
    windowFocus?.focusGroup(found.group)
    return
  }
  const target = openSessionInSplit(groups, inst, session, direction)
  windowFocus?.focusGroup(target)
}

/** Hard cap for a captured selection; longer quotes are truncated (logged). */
const SIDE_TASK_QUOTE_MAX_CHARS = 8000

/**
 * New Side Task (新建侧边任务): fork the current session into a read-only-mode
 * side task, open it in a right-split editor tab, and — when text was selected
 * — prefill its prompt with that text as a quote. The selection is optional:
 * the command is also the plain "open a side chat on this session" entry, so it
 * works from the chat context menu on a fork-capable, non-read-only session
 * (`acpChatForkSupported`) and from the command palette while a session editor
 * is in front (`ACP_SESSION_EDITOR_ACTIVE_WHEN`).
 *
 * The palette row is declared as an explicit menu entry instead of via `f1`,
 * because `registerAction2` ANDs `precondition` into *every* declared menu —
 * including the context menu, where a palette-only editor gate would silently
 * hide the row on the sticky-user-message host.
 */
export class NewSideTaskAction extends Action2 {
  static readonly ID = 'workbench.action.agent.newSideTask'
  constructor() {
    super({
      id: NewSideTaskAction.ID,
      icon: 'sparkle',
      title: localize2('action.agent.newSideTask', 'New Side Task'),
      category: CATEGORY,
      menu: [
        {
          id: MenuId.AcpChatContext,
          group: ACP_CHAT_CARD_GROUP,
          order: 9,
          when: 'acpChatForkSupported',
        },
        { id: MenuId.CommandPalette, when: ACP_SESSION_EDITOR_ACTIVE_WHEN },
      ],
      f1: false,
    })
  }

  override async run(
    accessor: ServicesAccessor,
    arg?: { sessionId?: unknown; resource?: unknown },
  ): Promise<void> {
    // Snapshot every service synchronously — the accessor dies past the first await.
    const sessions = accessor.get(IAcpSessionService)
    const editor = accessor.get(IEditorService)
    const groups = accessor.get(IEditorGroupsService)
    const inst = accessor.get(IInstantiationService)
    const notification = accessor.get(INotificationService)
    const logger = accessor
      .get(ILoggerService)
      .createLogger({ id: 'acp.sideTask', name: 'ACP Side Task' })

    const sessionId = resolveSessionTargetId(arg, editor, sessions)
    if (sessionId === undefined) return
    // The menu host gates the row on the clicked session's writability and fork
    // support; the palette can only gate on the editor type, so a session this
    // command must not fork still lands here. Turn both cases away up front —
    // the service rejects them with internal English messages that embed the
    // session id.
    const live = sessions.getById(sessionId)
    if (live?.readOnly) {
      notification.notify({
        severity: Severity.Error,
        message: localize(
          'agent.fork.foreign',
          'Open the session in its own worktree before forking it.',
        ),
      })
      return
    }
    if (live !== undefined && !live.forkSupported.get()) {
      notification.notify({
        severity: Severity.Error,
        message: localize(
          'acp.sideTask.forkUnsupported',
          'This agent does not support side tasks.',
        ),
      })
      return
    }
    // A side task hides the parent baseline in the child, so live work does not
    // leak into it — only the unfinished handshake (no durable id yet) blocks it.
    if (live !== undefined && isSessionForkBlocked(live, 'sideTask')) {
      notification.notify({
        severity: Severity.Warning,
        message: localize(
          'agent.fork.running',
          'Wait for the current work to finish before forking.',
        ),
      })
      return
    }
    // Only the context-menu host can answer "what is selected": it passes the
    // clicked session id, and its selection is still readable when the menu
    // item's run executes (same pattern as CopySelectedTextAction). The palette
    // passes no args, and reading the DOM there would pick up whatever the user
    // highlighted inside the quick input instead.
    const fromMenu = menuSessionArg(arg) !== undefined
    let quote: { text: string; label: string } | undefined
    if (fromMenu) {
      // The selection belongs to the window hosting the chat, not the main one;
      // Card Vim's snapshot covers the menu-focus case where it was cleared.
      const text = readChatSelectionText(resolveSessionWidget(accessor, sessionId)).trim()
      if (text.length > 0) {
        let clipped = text
        if (clipped.length > SIDE_TASK_QUOTE_MAX_CHARS) {
          logger.info(`[acp] side-task quote truncated: ${clipped.length} chars`)
          clipped = `${clipped.slice(0, SIDE_TASK_QUOTE_MAX_CHARS)}…`
        }
        quote = { text: clipped, label: clipped.replace(/\s+/g, ' ').slice(0, 60) }
      }
    }

    let side: IAcpSession
    try {
      side = await sessions.forkSideTask(sessionId, quote)
    } catch (err) {
      const message =
        err instanceof AcpForeignWorktreeError
          ? localize(
              'agent.fork.foreign',
              'Open the session in its own worktree before forking it.',
            )
          : localize('acp.sideTask.forkFailed', 'Could not create the side chat: {message}', {
              message: (err as Error).message,
            })
      notification.notify({ severity: Severity.Error, message })
      return
    }

    openSessionInRightSplit(groups, inst, side)
    // Prefill (not auto-send) the side chat with the quote as a markdown
    // blockquote — the user edits and sends manually, mirroring Codex. Without
    // a quote the input stays untouched, so the user starts from a blank slate.
    if (quote !== undefined) {
      AcpPromptReplaceInbox.deposit(side.id, {
        text: `${formatMarkdownBlockquote(quote.text)}\n\n`,
        contexts: [],
      })
    }
  }
}

/**
 * Open Side Task (打开侧边任务): the command-palette twin of the parent chat's
 * "Side Tasks (N)" popover — pick one of the current session's direct side tasks
 * and open (or focus) it in a right split, auto-resuming it when it is not
 * resident. The list is the popover's exact set: the same direct children, the
 * same most-recent-first order.
 *
 * No default keybinding (bind one in the Keyboard Shortcuts editor if wanted);
 * a session with no side tasks is a silent no-op, matching what the popover
 * does when it renders nothing.
 */
export class OpenSideTaskAction extends Action2 {
  static readonly ID = 'workbench.action.agent.openSideTask'
  constructor() {
    super({
      id: OpenSideTaskAction.ID,
      title: localize2('action.agent.openSideTask', 'Open Side Task…'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(
    accessor: ServicesAccessor,
    arg?: { sessionId?: unknown; resource?: unknown },
  ): Promise<void> {
    // Snapshot every service synchronously — the accessor dies past the first await.
    const sessions = accessor.get(IAcpSessionService)
    const history = accessor.get(IAcpSessionHistoryService)
    const editor = accessor.get(IEditorService)
    const groups = accessor.get(IEditorGroupsService)
    const inst = accessor.get(IInstantiationService)
    const quickInput = accessor.get(IQuickInputService)
    const dialogService = accessor.get(IDialogService)
    const config = accessor.get(IConfigurationService)
    const auxWindows = accessor.get(IAuxiliaryEditorWindowService)
    // Mutable out-param: the quick pick writes the modifier state at acceptance.
    const keyMods = { ctrl: false, alt: false }

    const sessionId = resolveSessionTargetId(arg, editor, sessions)
    if (sessionId === undefined) return
    const children = directSideTaskChildren(history.list(), durableSessionId(sessions, sessionId))
    if (children.length === 0) return

    // The item id is the durable id: it is what history and `sideTaskOf` are
    // keyed by, and what sessionRowTarget resolves the pick back through.
    const items: IQuickPickItem[] = children.map((child) => ({
      id: child.id,
      label: child.title,
      description: relativeTime(child.lastUsedAt),
    }))
    const picked = await quickInput.pick(items, {
      placeholder: localize('acp.sideTask.open.placeholder', 'Open a side task'),
      keyMods,
      onItemRemove: (item) => {
        // Resolve the subtree synchronously: the confirm dialog can outlive the
        // row set this click was based on. A row that vanished from history
        // meanwhile still goes through the full cascade — its durable link must
        // be forgotten, or a later sweep would rebuild it under its parent.
        const ids = collectSideTaskDescendants(history.list(), item.id)
        return (async () => {
          try {
            if (!(await confirmSideTaskRemoval(ids, dialogService, config))) return false
          } catch (err) {
            console.warn('[side-task] delete confirmation failed', err)
            return false
          }
          // Hide the row as soon as the user confirms; the agent round-trip runs
          // in the background so a slow delete never holds the picker open.
          void deleteSideTasks(ids, sessions, history, groups).catch((err) =>
            console.warn('[side-task] delete cascade failed', err),
          )
          return true
        })()
      },
    })
    if (!picked) return

    const target = sessionRowTarget(sessions, history, picked.id)
    if (target === undefined) return
    if (
      resolveQuickPickOpenTarget(keyMods) === 'newWindow' &&
      (await openSessionInNewWindow(groups, inst, auxWindows, target))
    ) {
      return
    }
    openSessionInRightSplit(groups, inst, target)
  }
}

/**
 * Go to Parent Session (转到父会话): the command-palette twin of a side task's
 * "Parent Session" chip. Focuses the parent's existing tab wherever it lives —
 * stealing it into a fresh split would shuffle the user's layout on every use —
 * and only opens a left split when no tab exists.
 *
 * No default keybinding; a session that is not a side task (or whose parent row
 * is gone) is a silent no-op, matching the chip rendering nothing there.
 */
export class GoToParentSessionAction extends Action2 {
  static readonly ID = 'workbench.action.agent.goToParentSession'
  constructor() {
    super({
      id: GoToParentSessionAction.ID,
      title: localize2('action.agent.goToParentSession', 'Go to Parent Session'),
      category: CATEGORY,
      f1: true,
    })
  }

  override run(
    accessor: ServicesAccessor,
    arg?: { sessionId?: unknown; resource?: unknown },
  ): void {
    const sessions = accessor.get(IAcpSessionService)
    const history = accessor.get(IAcpSessionHistoryService)
    const editor = accessor.get(IEditorService)
    const groups = accessor.get(IEditorGroupsService)
    const inst = accessor.get(IInstantiationService)
    const windowFocus = accessor.get(IWindowFocusService)

    const sessionId = resolveSessionTargetId(arg, editor, sessions)
    if (sessionId === undefined) return
    const parent = sideTaskParentOf(history.list(), durableSessionId(sessions, sessionId))
    if (parent === undefined) return
    const target = sessionRowTarget(sessions, history, parent.id)
    if (target === undefined) return
    revealSessionEditor(groups, inst, target, GroupDirection.Left, windowFocus)
  }
}
