/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Shared scope bar for AI settings that are layered by workspace: Global (the
 *  host's aiSettings.json), Workspace (shared `.universe-editor/aiSettings.json`
 *  inside the working directory) and Local (a machine-local personal override
 *  keyed by authority + cwd). Workspace/local target a sub-project directory
 *  picked from ISubProjectService when available, defaulting to the workspace
 *  root.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  IStorageService,
  IWorkspaceService,
  REMOTE_SCHEME,
  StorageScope,
  localize,
  normalizeRemoteAuthority,
  type AiConfigLayer,
  type AiSettingsTarget,
  type AiWorkspaceContext,
} from '@universe-editor/platform'
import { Select } from '@universe-editor/workbench-ui'
import {
  ISubProjectService,
  type SubProjectScope,
} from '../../services/acp/session/acpSubProjectService.js'
import { useEventSubscription, useOptionalService, useService } from '../useService.js'
import styles from './AiSettingsEditor.module.css'

export type AiConfigScopeLayer = AiConfigLayer

export interface AiConfigScopeState {
  readonly layer: AiConfigLayer
  readonly setLayer: (layer: AiConfigLayer) => void
  readonly context: AiWorkspaceContext | undefined
  readonly scopes: readonly SubProjectScope[]
  readonly scopeIndex: number
  readonly setScopeIndex: (index: number) => void
  readonly workspaceAvailable: boolean
}

export function aiConfigLayerLabel(layer: AiConfigLayer): string {
  if (layer === 'global') return localize('aiConfig.layer.global', 'Global')
  if (layer === 'workspace') return localize('aiConfig.layer.workspace', 'Workspace')
  return localize('aiConfig.layer.local', 'Local')
}

/** Shared write target for the current selection; global ignores the directory. */
export function settingsTargetFor(scope: AiConfigScopeState): AiSettingsTarget {
  const context = scope.context
  return {
    layer: scope.layer,
    cwd: context?.cwd ?? '',
    ...(context?.authority !== undefined ? { authority: context.authority } : {}),
  }
}

const LAYER_STORAGE_KEY = 'ai.settings.scope.layer'
const TARGET_STORAGE_KEY = 'ai.settings.scope.target'

interface StoredTarget {
  readonly cwd: string
  readonly authority?: string
}

function isAiConfigLayer(value: unknown): value is AiConfigLayer {
  return value === 'global' || value === 'workspace' || value === 'local'
}

function parseStoredTarget(value: unknown): StoredTarget | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const cwd = record['cwd']
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const authority = record['authority']
  if (authority !== undefined && typeof authority !== 'string') return undefined
  const normalized =
    typeof authority === 'string' && authority.length > 0
      ? normalizeRemoteAuthority(authority)
      : undefined
  return normalized !== undefined ? { cwd, authority: normalized } : { cwd }
}

function serializeTarget(cwd: string, authority: string | undefined): StoredTarget {
  const normalized =
    authority !== undefined && authority.length > 0
      ? normalizeRemoteAuthority(authority)
      : undefined
  return normalized !== undefined ? { cwd, authority: normalized } : { cwd }
}

export function useAiConfigScope(): AiConfigScopeState {
  const workspace = useService(IWorkspaceService)
  const subProjects = useOptionalService(ISubProjectService)
  const storage = useOptionalService(IStorageService)
  const [requestedLayer, setLayerState] = useState<AiConfigLayer>('global')
  const [target, setTargetState] = useState<StoredTarget | undefined>(undefined)
  const [loadedScopes, setLoadedScopes] = useState<readonly SubProjectScope[]>([])
  const [version, setVersion] = useState(0)
  const layerTouchedRef = useRef(false)
  const targetTouchedRef = useRef(false)

  const folder = workspace.current?.folder
  const workspaceAvailable = folder !== undefined
  const workspaceAuthority =
    folder?.scheme === REMOTE_SCHEME && folder.authority
      ? normalizeRemoteAuthority(folder.authority)
      : undefined

  useEffect(() => {
    if (!storage) return
    let active = true
    void storage
      .get<unknown>(LAYER_STORAGE_KEY, StorageScope.GLOBAL)
      .then((stored) => {
        if (active && !layerTouchedRef.current && isAiConfigLayer(stored)) {
          setLayerState(stored)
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

  useEventSubscription(
    () => [
      workspace.onDidChangeWorkspace(() => {
        setLoadedScopes([])
        setVersion((v) => v + 1)
      }),
      ...(subProjects ? [subProjects.onDidChange(() => setVersion((v) => v + 1))] : []),
    ],
    [workspace, subProjects],
  )

  useEffect(() => {
    let active = true
    if (!subProjects || !workspaceAvailable) {
      setLoadedScopes([])
      return
    }
    void subProjects
      .getScopes()
      .then((next) => {
        if (active) setLoadedScopes(next)
      })
      .catch((error) => {
        console.debug('aiConfigScope: sub-project scopes unavailable', error)
        if (active) setLoadedScopes([])
      })
    return () => {
      active = false
    }
  }, [subProjects, workspaceAvailable, folder, version])

  const scopes = useMemo((): readonly SubProjectScope[] => {
    if (!workspaceAvailable || folder === undefined) return []
    if (loadedScopes.length > 0) return loadedScopes
    return [
      {
        cwd: folder.fsPath,
        ...(workspaceAuthority !== undefined ? { authority: workspaceAuthority } : {}),
        source: 'workspace',
        label: localize('aiConfig.scope.workspaceRoot', 'Workspace root'),
      },
    ]
  }, [workspaceAvailable, folder, loadedScopes, workspaceAuthority])

  const matchedIndex =
    target !== undefined
      ? scopes.findIndex(
          (entry) =>
            entry.cwd === target.cwd &&
            serializeTarget(entry.cwd, entry.authority).authority === target.authority,
        )
      : -1
  const safeIndex = matchedIndex >= 0 ? matchedIndex : 0
  const selected = scopes[safeIndex]

  const setScopeIndex = useCallback(
    (index: number) => {
      const picked = scopes[index]
      if (picked === undefined) return
      const next = serializeTarget(picked.cwd, picked.authority)
      targetTouchedRef.current = true
      setTargetState(next)
      if (storage) void storage.set(TARGET_STORAGE_KEY, next, StorageScope.GLOBAL).catch(() => {})
    },
    [scopes, storage],
  )

  const context = useMemo((): AiWorkspaceContext | undefined => {
    if (selected !== undefined) {
      const authority =
        selected.authority !== undefined && selected.authority.length > 0
          ? normalizeRemoteAuthority(selected.authority)
          : undefined
      return {
        cwd: selected.cwd,
        ...(authority !== undefined ? { authority } : {}),
      }
    }
    if (folder !== undefined) {
      return {
        cwd: folder.fsPath,
        ...(workspaceAuthority !== undefined ? { authority: workspaceAuthority } : {}),
      }
    }
    return undefined
  }, [selected, folder, workspaceAuthority])

  const setLayer = useCallback(
    (next: AiConfigLayer): void => {
      if (next !== 'global' && !workspaceAvailable) return
      layerTouchedRef.current = true
      setLayerState(next)
      if (storage) void storage.set(LAYER_STORAGE_KEY, next, StorageScope.GLOBAL).catch(() => {})
    },
    [workspaceAvailable, storage],
  )

  const activeLayer: AiConfigLayer = workspaceAvailable ? requestedLayer : 'global'

  return {
    layer: activeLayer,
    setLayer,
    context,
    scopes,
    scopeIndex: safeIndex,
    setScopeIndex,
    workspaceAvailable,
  }
}

export function AiConfigScopeBar({
  scope,
  note,
}: {
  readonly scope: AiConfigScopeState
  readonly note?: string
}) {
  const layers: readonly AiConfigLayer[] = ['global', 'workspace', 'local']
  const dirOptions = scope.scopes.map((entry, index) => ({
    value: String(index),
    label:
      entry.label.length > 0
        ? entry.label
        : localize('aiConfig.scope.workspaceRoot', 'Workspace root'),
  }))
  return (
    <div className={styles['scopeBar']} data-testid="ai-config-scope-bar">
      <div className={styles['scopeRow']}>
        <div
          className={styles['scopeTabs']}
          role="tablist"
          aria-label={localize('aiConfig.scope.layers', 'Settings scope')}
        >
          {layers.map((candidate) => {
            const disabled = candidate !== 'global' && !scope.workspaceAvailable
            const active = scope.layer === candidate
            return (
              <button
                key={candidate}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={disabled}
                className={`${styles['scopeTab']}${active ? ` ${styles['scopeTabActive']}` : ''}`}
                data-testid={`ai-config-scope-${candidate}`}
                onClick={() => scope.setLayer(candidate)}
              >
                {aiConfigLayerLabel(candidate)}
              </button>
            )
          })}
        </div>
        {scope.workspaceAvailable && (
          <div className={styles['scopeTarget']}>
            <span className={styles['scopeTargetLabel']}>
              {localize('aiConfig.scope.directory', 'Target folder')}
            </span>
            <Select
              value={String(scope.scopeIndex)}
              options={dirOptions}
              aria-label={localize('aiConfig.scope.directory', 'Target folder')}
              data-testid="ai-config-scope-dir"
              disabled={scope.layer === 'global' || dirOptions.length <= 1}
              onChange={(value) => scope.setScopeIndex(Number(value))}
            />
          </div>
        )}
      </div>
      {!scope.workspaceAvailable && (
        <div className={styles['scopeHint']} data-testid="ai-config-scope-hint">
          {localize(
            'aiConfig.scope.noWorkspace',
            'Open a folder to use workspace or local settings. Global settings apply everywhere.',
          )}
        </div>
      )}
      {note !== undefined && (
        <div className={styles['scopeNote']} data-testid="ai-config-scope-note">
          {note}
        </div>
      )}
    </div>
  )
}
