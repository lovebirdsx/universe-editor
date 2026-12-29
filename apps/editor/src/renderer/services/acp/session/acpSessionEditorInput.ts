/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Editor input for the full-screen Agent session view. Keyed by the
 *  agent-issued `sessionId` — durable across editor restarts and identical
 *  to the id used by AcpSessionService / AcpSessionHistoryService.
 *--------------------------------------------------------------------------------------------*/

import {
  autorun,
  EditorInput,
  IInstantiationService,
  IUriIdentityService,
  IWorkspaceService,
  localize,
  observableValue,
  URI,
  type IDialogService,
  type IDisposable,
  type IObservable,
  type ISettableObservable,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { IAcpSessionService } from './acpSessionService.js'
import { isSessionWorking } from './acpSessionStatus.js'
import {
  IAcpSessionHistoryService,
  sessionCwdScopeRel,
  sideTaskChildCounts,
} from './acpSessionHistory.js'
import { IAcpChatWidgetService } from './acpChatWidgetService.js'
import { agentIconId } from '../acpAgentRegistry.js'
import { resolveLiveSessionTitle, truncateSessionTitle } from './acpSessionTitle.js'

export class AcpSessionEditorInput extends EditorInput {
  static readonly TYPE_ID = 'acp.session'

  private readonly _resource: URI
  private _lastTitle: string
  private _isSideTask = false
  private _titleSub: IDisposable | undefined
  private readonly _workspaceFolder: ISettableObservable<IWorkspaceService['current']>
  private readonly _hasSubdirCwd: ISettableObservable<boolean>
  /** True while the session cwd is a *strict* subdirectory of the open
   *  workspace — drives the tab's folder badge next to the agent icon. Same
   *  judgement as the chat's SessionCwdPill (sessionCwdScopeRel). */
  readonly hasSubdirCwd: IObservable<boolean>
  private _cwdSub: IDisposable | undefined
  private readonly _sideTaskCount: ISettableObservable<number>
  /** Direct side tasks forked off this session; drives the tab's count hint. */
  readonly sideTaskCount: IObservable<number>
  private readonly _hasAutomation: ISettableObservable<boolean>
  /** True when an agent trigger started this session; drives the palette / tab menus. */
  readonly hasAutomation: IObservable<boolean>
  private readonly _isVisible: ISettableObservable<boolean>

  /**
   * `agentId` is captured at construction so a stale serialized input — left
   * over from a previous run after the agent subprocess has died — can offer
   * a reconnect button against the right agent without us guessing.
   */
  constructor(
    readonly sessionId: string,
    readonly agentId: string | undefined,
    initialTitle: string | undefined,
    @IAcpSessionService private readonly _sessions: IAcpSessionService,
    @IAcpSessionHistoryService private readonly _history: IAcpSessionHistoryService,
    @IAcpChatWidgetService private readonly _chatWidgetService: IAcpChatWidgetService,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
  ) {
    super()
    this._resource = URI.from({ scheme: 'universe', path: `/acp/session/${sessionId}` })
    this._hasSubdirCwd = observableValue<boolean>(`acpSessionCwdBadge:${sessionId}`, false)
    this.hasSubdirCwd = this._hasSubdirCwd
    this._sideTaskCount = observableValue<number>(`acpSessionSideTaskCount:${sessionId}`, 0)
    this.sideTaskCount = this._sideTaskCount
    this._hasAutomation = observableValue<boolean>(`acpSessionHasAutomation:${sessionId}`, false)
    this.hasAutomation = this._hasAutomation
    this._isVisible = observableValue<boolean>(`acpSessionVisible:${sessionId}`, true)
    this._lastTitle =
      initialTitle !== undefined && initialTitle.length > 0
        ? truncateSessionTitle(initialTitle)
        : this._computeTitle()
    // Watch live session title + history entry title so renames + resumed
    // sessions update the tab label without manual refresh. The autorun fires
    // synchronously once; we only emit onDidChangeLabel on actual changes.
    this._titleSub = autorun((r) => {
      // Subscribe to entries so history-side renames also trigger us.
      this._history.entries.read(r)
      // History hydration can reveal the automation after the tab was built.
      this._hasAutomation.set(this._computeHasAutomation(), undefined)
      // history.title 优先于 live.title——后者是构造时锁定的死字符串，rename 后并不会更新。
      // 没拿到 title 时不要回落到 sessionId 覆盖构造期写入的 initialTitle / _computeTitle 结果。
      const title = resolveLiveSessionTitle(this._history, this._sessions, this.sessionId)
      const sideTask = this._history.get(this.sessionId)?.sideTaskOf !== undefined
      const dirty = sideTask !== this._isSideTask
      this._isSideTask = sideTask
      if (title === undefined) {
        if (dirty) this._onDidChangeLabel.fire()
        return
      }
      const truncated = truncateSessionTitle(title)
      if (truncated !== this._lastTitle) {
        this._lastTitle = truncated
        this._onDidChangeLabel.fire()
      } else if (dirty) {
        // Side-task flag flipped without a title change (history hydrated after
        // construction) — the tab badge depends on it, so still re-render.
        this._onDidChangeLabel.fire()
      }
    })
    this._register(this._titleSub)

    // Track the strict-subdirectory cwd badge for the tab. The cwd resolves
    // from the live session (when resident) or the history row (a restored,
    // not-yet-live input), and the judgement refreshes on history hydration
    // and workspace swaps.
    // NOTE: observableValue + registered listener instead of observableFromEvent —
    // the latter's internal event subscription is an unparented tracked
    // disposable that outlives teardown while this input sits in an open tab
    // (singleton-exempt), which the e2e leak detector flags.
    this._workspaceFolder = observableValue<IWorkspaceService['current']>(
      `acpSessionWorkspace:${sessionId}`,
      this._workspace.current,
    )
    this._register(
      this._workspace.onDidChangeWorkspace(() => {
        this._workspaceFolder.set(this._workspace.current, undefined)
      }),
    )
    this._cwdSub = autorun((r) => {
      this._history.entries.read(r)
      this._workspaceFolder.read(r)
      const root = this._workspace.current?.folder?.fsPath
      const cwd =
        this._sessions.getById(this.sessionId)?.cwd ?? this._history.get(this.sessionId)?.cwd
      const next = sessionCwdScopeRel(this._uriIdentity, root, cwd) !== null
      if (next !== this._hasSubdirCwd.get()) this._hasSubdirCwd.set(next, undefined)
    })
    this._register(this._cwdSub)

    // Direct side-task count for the tab hint. `sideTaskOf` keys the durable id;
    // a freshly created tab may still hold the local id until attach.
    this._register(
      autorun((r) => {
        const entries = this._history.entries.read(r)
        const live = this._sessions.getById(this.sessionId)
        const durableId = live?.sessionIdOnAgent.read(r) ?? this.sessionId
        const next = sideTaskChildCounts(entries).get(durableId) ?? 0
        if (next !== this._sideTaskCount.get()) this._sideTaskCount.set(next, undefined)
      }),
    )
  }

  override get typeId(): string {
    return AcpSessionEditorInput.TYPE_ID
  }

  override get resource(): URI {
    return this._resource
  }

  override getName(): string {
    return this._lastTitle
  }

  override get keepAliveWhenInactive(): boolean {
    return true
  }

  override get lazyKeepAliveMount(): boolean {
    return true
  }

  override get preserveLayoutWhenInactive(): boolean {
    return true
  }

  override get reclaimableWhenHidden(): boolean {
    // Only a mounted live ChatBody can be dropped safely; resumer/paused/error/
    // foreign previews carry one-shot state that must survive hiding.
    return this._sessions.getById(this.sessionId) !== undefined
  }

  get isVisible(): boolean {
    return this._isVisible.get()
  }

  override setVisible(visible: boolean): void {
    this._isVisible.set(visible, undefined)
  }

  override getIconId(): string {
    return agentIconId(this.agentId)
  }

  /** True when this session was forked off a parent chat as a side task. */
  get isSideTask(): boolean {
    return this._isSideTask
  }

  /** Snapshot of the history row's pinned flag, for the tab context-menu `when`. */
  get isPinned(): boolean {
    return this._history.get(this._durableSessionId())?.pinned === true
  }

  /** Snapshot of the history row's archived flag, for the tab context-menu `when`. */
  get isArchived(): boolean {
    return this._history.get(this._durableSessionId())?.archived === true
  }

  /** True when an agent trigger started this session; drives the tab / palette `when`. */
  private _computeHasAutomation(): boolean {
    return (
      this._sessions.getById(this.sessionId)?.automation !== undefined ||
      this._history.get(this._durableSessionId())?.automation !== undefined
    )
  }

  /** A fresh session still holds its local uuid; history is keyed by the agent id. */
  private _durableSessionId(): string {
    return this._sessions.getById(this.sessionId)?.sessionIdOnAgent.get() ?? this.sessionId
  }

  override focus(): boolean {
    // `sessionId` may be the durable agent-issued id — a split clone round-trips
    // through serialize/deserialize, which stores sessionIdOnAgent for restart
    // resume — but the widget registry is keyed by the live session's local id.
    // Resolve to the local id so a split clone still finds its ChatBody widget.
    const localId = this._sessions.getById(this.sessionId)?.id ?? this.sessionId
    // Restore whichever surface the user last used inside the chat: re-entering
    // the tab must not pull them out of the message card they were reading.
    // Commands that mean "focus the input" go through focusSessionInput.
    return this._chatWidgetService.focusSession(localId)
  }

  override async confirmClose(dialogService: IDialogService): Promise<boolean> {
    const session = this._sessions.getById(this.sessionId)
    // A `run_in_background` task outliving the settled turn still counts: the
    // core status reads 'idle' while it runs, yet closing the tab disposes the
    // session and kills the agent process underneath it.
    if (session === undefined || !isSessionWorking(session)) return true
    const result = await dialogService.confirm({
      message: localize('acp.confirmClose.message', 'Session "{title}" is still running.', {
        title: session.title,
      }),
      detail: localize('acp.confirmClose.detail', 'Closing it will stop the running agent.'),
      primaryButton: localize('acp.confirmClose.close', 'Close'),
      cancelButton: localize('dialog.default.cancel', 'Cancel'),
      type: 'warning',
    })
    return result.confirmed
  }

  private _computeTitle(): string {
    const raw =
      resolveLiveSessionTitle(this._history, this._sessions, this.sessionId) ?? this.sessionId
    return truncateSessionTitle(raw)
  }

  override serialize(): string {
    // sessionId 在内存里是本地稳定 id；持久化时改存 agent 颁发的 durable id，
    // 这样重启后才能凭它在 history 里 resume。连接尚未完成（无 agent id）时回落到本地 id。
    const live = this._sessions.getById(this.sessionId)
    const durableId = live?.sessionIdOnAgent.get() ?? this.sessionId
    return JSON.stringify({
      sessionId: durableId,
      ...(this.agentId !== undefined ? { agentId: this.agentId } : {}),
      title: this._lastTitle,
    })
  }

  static deserialize(data: unknown, accessor?: ServicesAccessor): AcpSessionEditorInput | null {
    if (typeof data !== 'string' || !accessor) return null
    try {
      const parsed = JSON.parse(data) as {
        sessionId?: unknown
        agentId?: unknown
        title?: unknown
      }
      if (typeof parsed.sessionId !== 'string' || parsed.sessionId.length === 0) return null
      const agentId = typeof parsed.agentId === 'string' ? parsed.agentId : undefined
      const title = typeof parsed.title === 'string' ? parsed.title : undefined
      const inst = accessor.get(IInstantiationService)
      return inst.createInstance(AcpSessionEditorInput, parsed.sessionId, agentId, title)
    } catch {
      return null
    }
  }
}
