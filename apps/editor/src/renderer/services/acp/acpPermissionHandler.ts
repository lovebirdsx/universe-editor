/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpPermissionHandler — auto-approve policy + persistence helper.
 *
 *  The interactive flow (presenting the request to the user) lives in
 *  AcpSessionService so each session can render an inline card rather than
 *  a global modal. This helper only:
 *    - decides whether a request can be silently approved against
 *      `acp.permissions.autoApprove`
 *    - records an `allow_always` decision back into the Project layer of the
 *      same setting when a workspace is open (User layer otherwise), so
 *      subsequent matching requests short-circuit too.
 *--------------------------------------------------------------------------------------------*/

import {
  ConfigurationTarget,
  createDecorator,
  IConfigurationService,
  InstantiationType,
  IWorkspaceService,
  IWorkspaceTrustManagementService,
  registerSingleton,
} from '@universe-editor/platform'
import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk'

export interface IAcpPermissionHandler {
  readonly _serviceBrand: undefined
  /**
   * If the request's `toolCall.kind` is in the user's autoApprove list, return
   * a `selected` result naming the first `allow_*` option. Returns `undefined`
   * when the request must be presented to the user.
   */
  tryAutoApprove(params: RequestPermissionRequest): RequestPermissionResponse | undefined
  /**
   * Persist `kind` into the Project layer (workspace open) or User layer
   * (no workspace) of `acp.permissions.autoApprove`.
   */
  persistAllow(kind: string): void
}

export const IAcpPermissionHandler = createDecorator<IAcpPermissionHandler>('acpPermissionHandler')

export class AcpPermissionHandler implements IAcpPermissionHandler {
  declare readonly _serviceBrand: undefined

  constructor(config: IConfigurationService, workspace: IWorkspaceService)
  constructor(
    config: IConfigurationService,
    workspace: IWorkspaceService,
    workspaceTrust: IWorkspaceTrustManagementService,
  )
  constructor(
    @IConfigurationService private readonly _config: IConfigurationService,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IWorkspaceTrustManagementService
    private readonly _workspaceTrust?: IWorkspaceTrustManagementService,
  ) {}

  tryAutoApprove(params: RequestPermissionRequest): RequestPermissionResponse | undefined {
    const kind = params.toolCall.kind
    if (!kind) return undefined
    if (!this._allowList().has(kind)) return undefined
    const allow = params.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always')
    if (!allow) return undefined
    return { outcome: { outcome: 'selected', optionId: allow.optionId } }
  }

  persistAllow(kind: string): void {
    const allowList = this._allowList()
    if (allowList.has(kind)) return
    const workspace = this._workspace.current
    if (workspace && this._workspaceTrustGrantsProjectAccess()) {
      const projectList = this._projectAllowList()
      if (projectList.includes(kind)) return
      this._config.update(
        'acp.permissions.autoApprove',
        [...projectList, kind],
        ConfigurationTarget.Project,
      )
      return
    }
    const userList = this._userAllowList()
    if (userList.includes(kind)) return
    this._config.update(
      'acp.permissions.autoApprove',
      [...userList, kind],
      ConfigurationTarget.User,
    )
  }

  private _allowList(): ReadonlySet<string> {
    if (this._workspace.current && !this._workspaceTrustGrantsProjectAccess()) {
      return new Set(this._userAllowList())
    }
    return new Set(this._stringList(this._config.get<unknown>('acp.permissions.autoApprove')))
  }

  private _projectAllowList(): string[] {
    return this._stringList(
      this._config.getLayerSnapshot(ConfigurationTarget.Project)['acp.permissions.autoApprove'],
    )
  }

  private _userAllowList(): string[] {
    return this._stringList(
      this._config.getValueForTarget<unknown>(
        'acp.permissions.autoApprove',
        ConfigurationTarget.User,
      ),
    )
  }

  private _workspaceTrustGrantsProjectAccess(): boolean {
    return this._workspaceTrust?.isWorkspaceTrusted() ?? true
  }

  private _stringList(raw: unknown): string[] {
    if (!Array.isArray(raw)) return []
    return raw.filter((s): s is string => typeof s === 'string')
  }
}

registerSingleton(IAcpPermissionHandler, AcpPermissionHandler, InstantiationType.Delayed)
