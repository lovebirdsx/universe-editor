/*---------------------------------------------------------------------------------------------
 *  Tests for AcpPermissionHandler — auto-approve list matching and layered persistence
 *  (Project when a workspace is open, User otherwise).
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import {
  ConfigurationService,
  ConfigurationTarget,
  Event,
  type IWorkspace,
  type IWorkspaceService,
  type IWorkspaceTrustManagementService,
  URI,
} from '@universe-editor/platform'
import type { RequestPermissionRequest, ToolKind } from '@agentclientprotocol/sdk'
import { AcpPermissionHandler } from '../acpPermissionHandler.js'

const KEY = 'acp.permissions.autoApprove'

class FakeWorkspaceService implements IWorkspaceService {
  declare readonly _serviceBrand: undefined
  readonly recent = []
  readonly onDidChangeWorkspace = Event.None
  readonly onDidChangeRecent = Event.None
  readonly whenReady: Promise<void> = Promise.resolve()

  constructor(private _current: IWorkspace | null = null) {}

  get current(): IWorkspace | null {
    return this._current
  }

  setCurrent(workspace: IWorkspace | null): void {
    this._current = workspace
  }

  async openFolder(): Promise<void> {}
  async closeFolder(): Promise<void> {}
  async removeRecent(): Promise<void> {}
  async clearRecent(): Promise<void> {}
}

function makeWorkspace(path = 'X:/workspace'): IWorkspace {
  return { folder: URI.file(path), name: path }
}

function makeRequest(
  kind?: ToolKind,
  options: RequestPermissionRequest['options'] = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_always' },
  ],
): RequestPermissionRequest {
  return {
    sessionId: 'session-1',
    toolCall: kind === undefined ? { toolCallId: 'tool-1' } : { toolCallId: 'tool-1', kind },
    options,
  }
}

function makeTrust(trusted: boolean): IWorkspaceTrustManagementService {
  return { isWorkspaceTrusted: () => trusted } as unknown as IWorkspaceTrustManagementService
}

function makeHandler(
  workspace: IWorkspace | null,
  config = new ConfigurationService(),
  trust?: IWorkspaceTrustManagementService,
) {
  return {
    config,
    handler:
      trust === undefined
        ? new AcpPermissionHandler(config, new FakeWorkspaceService(workspace))
        : new AcpPermissionHandler(config, new FakeWorkspaceService(workspace), trust),
  }
}

describe('AcpPermissionHandler.persistAllow', () => {
  it('writes to the User layer when no workspace is open', () => {
    const { config, handler } = makeHandler(null)
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['read'] })

    handler.persistAllow('edit')

    expect(config.getLayerSnapshot(ConfigurationTarget.User)[KEY]).toEqual(['read', 'edit'])
    expect(config.getLayerSnapshot(ConfigurationTarget.Project)[KEY]).toBeUndefined()
    expect(config.getLayerSnapshot(ConfigurationTarget.Memory)[KEY]).toBeUndefined()
    expect(config.get(KEY)).toEqual(['read', 'edit'])
  })

  it('writes only the newly allowed kind to an unset Project layer', () => {
    const { config, handler } = makeHandler(makeWorkspace())
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['read'] })

    handler.persistAllow('edit')

    expect(config.getLayerSnapshot(ConfigurationTarget.Project)[KEY]).toEqual(['edit'])
    expect(config.getLayerSnapshot(ConfigurationTarget.User)[KEY]).toEqual(['read'])
    expect(config.getLayerSnapshot(ConfigurationTarget.Memory)[KEY]).toBeUndefined()
    expect(config.get(KEY)).toEqual(['edit'])
  })

  it('appends to the Project layer raw list without copying User entries', () => {
    const { config, handler } = makeHandler(makeWorkspace())
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['read'] })
    config.loadLayer(ConfigurationTarget.Project, { [KEY]: ['search'] })

    handler.persistAllow('edit')

    expect(config.getLayerSnapshot(ConfigurationTarget.Project)[KEY]).toEqual(['search', 'edit'])
    expect(config.getLayerSnapshot(ConfigurationTarget.User)[KEY]).toEqual(['read'])
    expect(config.get(KEY)).toEqual(['search', 'edit'])
  })

  it('filters malformed entries in the raw Project list', () => {
    const { config, handler } = makeHandler(makeWorkspace())
    config.loadLayer(ConfigurationTarget.Project, { [KEY]: ['search', 42, null, { x: 1 }] })

    handler.persistAllow('edit')

    expect(config.getLayerSnapshot(ConfigurationTarget.Project)[KEY]).toEqual(['search', 'edit'])
  })

  it('is idempotent when the kind is already effectively allowed', () => {
    const { config, handler } = makeHandler(makeWorkspace())
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['read'] })
    const update = vi.spyOn(config, 'update')

    handler.persistAllow('read')

    expect(update).not.toHaveBeenCalled()
    expect(config.getLayerSnapshot(ConfigurationTarget.Project)[KEY]).toBeUndefined()
  })

  it('is idempotent across repeated calls for a new kind', () => {
    const { config, handler } = makeHandler(makeWorkspace())
    handler.persistAllow('edit')
    const update = vi.spyOn(config, 'update')

    handler.persistAllow('edit')

    expect(update).not.toHaveBeenCalled()
    expect(config.get(KEY)).toEqual(['edit'])
  })

  it('does not copy User entries when persisting into a newly opened workspace', () => {
    const workspace = new FakeWorkspaceService(null)
    const config = new ConfigurationService()
    const handler = new AcpPermissionHandler(config, workspace)
    handler.persistAllow('edit')
    expect(config.getLayerSnapshot(ConfigurationTarget.User)[KEY]).toEqual(['edit'])

    workspace.setCurrent(makeWorkspace())
    handler.persistAllow('read')

    expect(config.getLayerSnapshot(ConfigurationTarget.Project)[KEY]).toEqual(['read'])
    expect(config.getLayerSnapshot(ConfigurationTarget.User)[KEY]).toEqual(['edit'])
    expect(config.get(KEY)).toEqual(['read'])
  })

  it('does not copy an effectively allowed User kind into the Project layer', () => {
    const { config, handler } = makeHandler(makeWorkspace())
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['search'] })
    handler.persistAllow('search')
    expect(config.getLayerSnapshot(ConfigurationTarget.Project)[KEY]).toBeUndefined()

    config.update(KEY, undefined, ConfigurationTarget.User)
    expect(config.get(KEY)).toBeUndefined()
  })

  it('ignores malformed entries in the existing list', () => {
    const { config, handler } = makeHandler(null)
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['read', 42, null, { x: 1 }] })

    handler.persistAllow('edit')

    expect(config.getLayerSnapshot(ConfigurationTarget.User)[KEY]).toEqual(['read', 'edit'])
  })

  it('writes User rather than Project layer when the workspace is untrusted', () => {
    const { config, handler } = makeHandler(
      makeWorkspace(),
      new ConfigurationService(),
      makeTrust(false),
    )
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['read'] })
    config.loadLayer(ConfigurationTarget.Project, { [KEY]: ['search'] })

    handler.persistAllow('edit')

    expect(config.getLayerSnapshot(ConfigurationTarget.Project)[KEY]).toEqual(['search'])
    expect(config.getLayerSnapshot(ConfigurationTarget.User)[KEY]).toEqual(['read', 'edit'])
  })
})

describe('AcpPermissionHandler.tryAutoApprove', () => {
  it('approves only kinds present in the effective list (Project shadows User)', () => {
    const { config, handler } = makeHandler(makeWorkspace())
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['read'] })
    config.loadLayer(ConfigurationTarget.Project, { [KEY]: ['edit'] })

    expect(handler.tryAutoApprove(makeRequest('read'))).toBeUndefined()
    expect(handler.tryAutoApprove(makeRequest('edit'))).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    })
  })

  it('returns undefined for unknown or missing kinds', () => {
    const { config, handler } = makeHandler(null)
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['read'] })

    expect(handler.tryAutoApprove(makeRequest('edit'))).toBeUndefined()
    expect(handler.tryAutoApprove(makeRequest(undefined))).toBeUndefined()
  })

  it('returns undefined when no allow option is offered', () => {
    const { config, handler } = makeHandler(null)
    config.loadLayer(ConfigurationTarget.User, { [KEY]: ['edit'] })

    expect(
      handler.tryAutoApprove(
        makeRequest('edit', [{ optionId: 'reject', name: 'Reject', kind: 'reject_once' }]),
      ),
    ).toBeUndefined()
  })

  it('ignores workspace autoApprove entries in an untrusted workspace', () => {
    const trusted = makeHandler(makeWorkspace(), new ConfigurationService(), makeTrust(true))
    trusted.config.loadLayer(ConfigurationTarget.Project, { [KEY]: ['execute'] })
    expect(trusted.handler.tryAutoApprove(makeRequest('execute'))).toBeDefined()

    const untrusted = makeHandler(makeWorkspace(), new ConfigurationService(), makeTrust(false))
    untrusted.config.loadLayer(ConfigurationTarget.Project, { [KEY]: ['execute'] })
    untrusted.config.loadLayer(ConfigurationTarget.User, { [KEY]: ['read'] })
    expect(untrusted.handler.tryAutoApprove(makeRequest('execute'))).toBeUndefined()
    expect(untrusted.handler.tryAutoApprove(makeRequest('read'))).toBeDefined()
  })
})
