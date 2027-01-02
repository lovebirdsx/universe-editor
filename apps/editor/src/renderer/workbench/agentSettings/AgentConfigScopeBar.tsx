/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AgentConfigScopeBar — shared layer / working-directory picker for the agent
 *  settings panels. Holds the selected layer + sub-project target (workspace
 *  root by default, synced from ISubProjectService) and renders the compact
 *  effective / inherited value hints panels show next to each field.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  IStorageService,
  IWorkspaceService,
  REMOTE_SCHEME,
  StorageScope,
  localize,
  normalizeRemoteAuthority,
} from '@universe-editor/platform'
import { Select, type SelectOption } from '@universe-editor/workbench-ui'
import type { AgentConfigScope } from '../../../shared/ipc/claudeConfigService.js'
import {
  ISubProjectService,
  type SubProjectScope,
} from '../../services/acp/session/acpSubProjectService.js'
import { useOptionalService } from '../useService.js'
import styles from './AgentSettingsEditor.module.css'

export interface AgentConfigScopeState {
  readonly scope: AgentConfigScope
  readonly cwd: string | undefined
  readonly authority: string | undefined
  readonly scopes: readonly SubProjectScope[]
  readonly workspaceAvailable: boolean
  setScope(scope: AgentConfigScope): void
  setTarget(cwd: string, authority: string | undefined): void
}

const LAYER_STORAGE_KEY = 'agent.settings.scope.layer'
const TARGET_STORAGE_KEY = 'agent.settings.scope.target'

interface StoredTarget {
  readonly cwd: string
  readonly authority?: string
}

function isAgentConfigScope(value: unknown): value is AgentConfigScope {
  return value === 'user' || value === 'project' || value === 'local'
}

function parseStoredTarget(value: unknown): StoredTarget | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const cwd = record['cwd']
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const authority = record['authority']
  if (authority !== undefined && typeof authority !== 'string') return undefined
  return typeof authority === 'string' && authority.length > 0 ? { cwd, authority } : { cwd }
}

function serializeTarget(cwd: string, authority: string | undefined): StoredTarget {
  return authority !== undefined && authority.length > 0 ? { cwd, authority } : { cwd }
}

function scopeKey(scope: SubProjectScope): string {
  return `${scope.authority ?? ''}\u0000${scope.cwd}`
}

function sameScope(a: SubProjectScope, cwd: string | undefined, authority: string | undefined) {
  return a.cwd === cwd && (a.authority ?? undefined) === (authority ?? undefined)
}

function targetLabel(scope: SubProjectScope): string {
  switch (scope.source) {
    case 'workspace':
      return scope.label
    case 'configured':
      return `${scope.label} — ${localize('agentSettings.scope.target.configured', 'Configured project')}`
    case 'detected':
      return `${scope.label} — ${localize('agentSettings.scope.target.detected', 'Detected project')}`
  }
}

export function useAgentConfigScope(): AgentConfigScopeState {
  const workspace = useOptionalService(IWorkspaceService)
  const subProjects = useOptionalService(ISubProjectService)
  const storage = useOptionalService(IStorageService)
  const folder = workspace?.current?.folder
  const folderPath = folder?.fsPath
  const folderAuthority =
    folder?.scheme === REMOTE_SCHEME && folder.authority
      ? normalizeRemoteAuthority(folder.authority)
      : undefined
  const workspaceKey = workspace ? (folder?.toString() ?? '\u0000no-workspace') : ''

  const [loaded, setLoaded] = useState<{
    key: string
    scopes: readonly SubProjectScope[]
  }>({ key: workspaceKey, scopes: [] })
  const [requestedScope, setRequestedScope] = useState<AgentConfigScope>('user')
  const [target, setTargetState] = useState<StoredTarget | undefined>(undefined)
  const [reloadToken, setReloadToken] = useState(0)
  const scopeTouchedRef = useRef(false)
  const targetTouchedRef = useRef(false)

  useEffect(() => {
    if (!storage) return
    let active = true
    void storage
      .get<unknown>(LAYER_STORAGE_KEY, StorageScope.GLOBAL)
      .then((stored) => {
        if (active && !scopeTouchedRef.current && isAgentConfigScope(stored)) {
          setRequestedScope(stored)
        }
      })
      .catch(() => {})
    void storage
      .get<unknown>(TARGET_STORAGE_KEY, StorageScope.GLOBAL)
      .then((stored) => {
        if (!active || targetTouchedRef.current) return
        const parsed = parseStoredTarget(stored)
        if (parsed) setTargetState(parsed)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [storage])

  const workspaceRoot = useMemo<SubProjectScope | undefined>(() => {
    if (!folder || folderPath === undefined) return undefined
    return {
      cwd: folderPath,
      ...(folderAuthority !== undefined ? { authority: folderAuthority } : {}),
      source: 'workspace',
      label: localize('agentSettings.scope.workspaceRoot', 'Workspace root'),
    }
  }, [folder, folderPath, folderAuthority])

  useEffect(() => {
    const subscriptions: { dispose(): void }[] = []
    if (workspace) {
      subscriptions.push(
        workspace.onDidChangeWorkspace(() => {
          // Invalidate synchronously: the next render derives the new root from
          // workspace.current, so no write can reuse the previous directory while
          // sub-project scopes are still resolving.
          setLoaded({ key: '\u0000switching', scopes: [] })
          setReloadToken((value) => value + 1)
        }),
      )
    }
    if (subProjects) {
      subscriptions.push(subProjects.onDidChange(() => setReloadToken((value) => value + 1)))
    }
    return () => {
      for (const subscription of subscriptions) subscription.dispose()
    }
  }, [workspace, subProjects])

  useEffect(() => {
    let active = true
    let seq = 0
    const requestKey = workspaceKey
    const requestFolder = workspace?.current?.folder.toString()
    const currentFolder = () => workspace?.current?.folder.toString()
    const load = async () => {
      const current = ++seq
      if (!subProjects) {
        if (active && current === seq) setLoaded({ key: requestKey, scopes: [] })
        return
      }
      try {
        const next = await subProjects.getScopes()
        if (!active || current !== seq) return
        if (workspace && currentFolder() !== requestFolder) return
        setLoaded({ key: requestKey, scopes: next })
      } catch {
        if (active && current === seq) setLoaded({ key: requestKey, scopes: [] })
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [subProjects, workspace, workspaceKey, reloadToken])

  const scopes = useMemo<readonly SubProjectScope[]>(() => {
    if (workspace && !folder) return []
    if (loaded.key === workspaceKey && loaded.scopes.length > 0) return loaded.scopes
    return workspaceRoot ? [workspaceRoot] : []
  }, [workspace, folder, loaded, workspaceKey, workspaceRoot])

  let resolvedTarget: { cwd: string | undefined; authority: string | undefined }
  if (scopes.length === 0) {
    resolvedTarget = { cwd: undefined, authority: undefined }
  } else if (
    target !== undefined &&
    scopes.some((scope) => sameScope(scope, target.cwd, target.authority))
  ) {
    resolvedTarget = { cwd: target.cwd, authority: target.authority }
  } else {
    const fallback = scopes.find((scope) => scope.source === 'workspace') ?? scopes[0]!
    resolvedTarget = { cwd: fallback.cwd, authority: fallback.authority }
  }

  const workspaceAvailable = scopes.length > 0
  const scope: AgentConfigScope = workspaceAvailable ? requestedScope : 'user'

  const setScope = useCallback(
    (next: AgentConfigScope) => {
      if (next !== 'user' && !workspaceAvailable) return
      scopeTouchedRef.current = true
      setRequestedScope(next)
      if (storage) void storage.set(LAYER_STORAGE_KEY, next, StorageScope.GLOBAL).catch(() => {})
    },
    [workspaceAvailable, storage],
  )

  const setTarget = useCallback(
    (cwd: string, authority: string | undefined) => {
      targetTouchedRef.current = true
      const next = serializeTarget(cwd, authority)
      setTargetState(next)
      if (storage) void storage.set(TARGET_STORAGE_KEY, next, StorageScope.GLOBAL).catch(() => {})
    },
    [storage],
  )

  return {
    scope,
    cwd: resolvedTarget.cwd,
    authority: resolvedTarget.authority,
    scopes,
    workspaceAvailable,
    setScope,
    setTarget,
  }
}

export function AgentConfigScopeBar({ state }: { state: AgentConfigScopeState }) {
  const { scope, cwd, authority, scopes, workspaceAvailable } = state

  const layerOptions: readonly SelectOption<AgentConfigScope>[] = [
    {
      value: 'user',
      label: localize('agentSettings.scope.user', 'User (this host)'),
    },
    {
      value: 'project',
      label: localize('agentSettings.scope.project', 'Project (shared in working directory)'),
      disabled: !workspaceAvailable,
    },
    {
      value: 'local',
      label: localize('agentSettings.scope.local', 'Local (this machine only)'),
      disabled: !workspaceAvailable,
    },
  ]

  const selectedTarget = scopes.find((item) => sameScope(item, cwd, authority))
  const targetOptions: readonly SelectOption<string>[] = scopes.map((item) => {
    const label = targetLabel(item)
    return { value: scopeKey(item), label, text: label }
  })

  return (
    <div className={styles['scopeBar']} data-testid="agent-config-scope-bar">
      <div className={styles['scopeControls']}>
        <div className={styles['scopeField']}>
          <span className={styles['scopeLabel']}>
            {localize('agentSettings.scope.layer', 'Configuration layer')}
          </span>
          <Select
            className={styles['scopeSelect']}
            aria-label={localize('agentSettings.scope.layer', 'Configuration layer')}
            data-testid="agent-config-scope-select"
            value={scope}
            options={layerOptions}
            onChange={(next) => state.setScope(next)}
          />
        </div>

        {scope !== 'user' && (
          <div className={styles['scopeField']}>
            <span className={styles['scopeLabel']}>
              {localize('agentSettings.scope.directory', 'Working directory')}
            </span>
            <Select
              className={styles['scopeTargetSelect']}
              aria-label={localize('agentSettings.scope.directory', 'Working directory')}
              data-testid="agent-config-target-select"
              value={selectedTarget ? scopeKey(selectedTarget) : ''}
              options={targetOptions}
              disabled={scopes.length === 0}
              onChange={(key) => {
                const picked = scopes.find((item) => scopeKey(item) === key)
                if (picked) state.setTarget(picked.cwd, picked.authority)
              }}
            />
          </div>
        )}
      </div>

      {scope === 'project' && (
        <div className={styles['desc']}>
          {localize(
            'agentSettings.scope.project.desc',
            'Stored in the working directory and shared with the repository. Credentials cannot be stored in this layer — edit them in User or Local.',
          )}
        </div>
      )}
      {scope === 'local' && (
        <div className={styles['desc']}>
          {localize(
            'agentSettings.scope.local.desc',
            'Stored in the working directory for this machine only and not shared. Credentials and API keys are allowed in this layer.',
          )}
        </div>
      )}
      {!workspaceAvailable && (
        <div className={styles['desc']}>
          {localize(
            'agentSettings.scope.noWorkspace',
            'Open a workspace folder to use Project or Local layers.',
          )}
        </div>
      )}
    </div>
  )
}

export function agentConfigScopeShortLabel(scope: AgentConfigScope): string {
  switch (scope) {
    case 'user':
      return localize('agentSettings.scope.user.short', 'User')
    case 'project':
      return localize('agentSettings.scope.project.short', 'Project')
    case 'local':
      return localize('agentSettings.scope.local.short', 'Local')
  }
}

function formatLayerValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined
    return value.map((item) => String(item)).join(', ')
  }
  return undefined
}

function isEmptyLayerValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

function formatEffectiveLine(value: string, source: AgentConfigScope | undefined): string {
  return source
    ? localize('agentSettings.scope.effective', 'Effective: {value} ({source})', {
        value,
        source: agentConfigScopeShortLabel(source),
      })
    : localize('agentSettings.scope.effectiveNoSource', 'Effective: {value}', { value })
}

function formatInheritedLine(value: string, source: AgentConfigScope | undefined): string {
  return source
    ? localize('agentSettings.scope.inherited', 'Inherited: {value} ({source})', {
        value,
        source: agentConfigScopeShortLabel(source),
      })
    : localize('agentSettings.scope.inheritedNoSource', 'Inherited: {value}', { value })
}

export interface AgentConfigLayerHintProps {
  readonly scope: AgentConfigScope
  readonly own: unknown
  readonly effective: unknown
  readonly effectiveSource: AgentConfigScope | undefined
  readonly inherited: unknown
  readonly inheritedSource: AgentConfigScope | undefined
}

export function AgentConfigLayerHint({
  scope,
  own,
  effective,
  effectiveSource,
  inherited,
  inheritedSource,
}: AgentConfigLayerHintProps) {
  const ownEmpty = isEmptyLayerValue(own)
  const inheritedText = scope !== 'user' && ownEmpty ? formatLayerValue(inherited) : undefined
  const effectiveText = formatLayerValue(effective)
  const effectiveIsOwn =
    !ownEmpty && effectiveSource === scope && formatLayerValue(own) === effectiveText

  const lines: string[] = []
  if (inheritedText !== undefined) {
    lines.push(formatInheritedLine(inheritedText, inheritedSource))
  }
  const sameAsInherited =
    inheritedText !== undefined &&
    effectiveText === inheritedText &&
    effectiveSource === inheritedSource
  if (effectiveText !== undefined && !sameAsInherited && !effectiveIsOwn) {
    lines.push(formatEffectiveLine(effectiveText, effectiveSource))
  }

  if (lines.length === 0) return null
  return (
    <div className={styles['scopeHint']} data-testid="agent-config-layer-hint">
      {lines.map((line) => (
        <div key={line}>{line}</div>
      ))}
    </div>
  )
}
