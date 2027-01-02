/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  React hook over ICodexConfigService: loads the user / project / local layers
 *  (`~/.codex/config.toml`, `<cwd>/.codex/config.toml`,
 *  `<cwd>/.codex/config.local.toml`), exposes the raw selected layer plus the
 *  effective merged view, and writes through to the selected layer. User-layer
 *  credentials stay on the window host; the local layer may hold its own
 *  provider credentials, while the shared project layer may not.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  IAiModelService,
  INotificationService,
  Severity,
  localize,
  resolveProviderEntries,
  type AiResolvedProvider,
} from '@universe-editor/platform'
import {
  AGENT_SUBSCRIPTION_AUTH,
  CODEX_GATEWAY_PROVIDER_ID,
  ICodexConfigService,
  type AgentConfigLayerTarget,
  type AgentConfigScope,
  type CodexAuthStatus,
  type CodexSettings,
  type CodexSettingsPatch,
} from '../../../../shared/ipc/codexConfigService.js'
import type { AgentActiveAuth } from '../../../../shared/ai/agentActiveAuth.js'
import { deriveCodexGateway, findProviderById } from '../../../../shared/ai/providerDerivation.js'
import {
  EMPTY_CODEX_LAYERS,
  codexLayersBelow,
  mergeCodexLayers,
  normalizeAgentConfigSelection,
  sanitizeCodexLayerPatch,
  type AgentConfigSelection,
  type CodexConfigLayers,
} from '../agentConfigLayers.js'
import { useService } from '../../useService.js'
import { useRemoteAuthority } from '../../useRemoteAuthority.js'

export interface UseCodexConfig {
  /** Raw settings of the currently selected layer. */
  readonly settings: CodexSettings
  readonly loaded: boolean
  readonly configPath: string
  /** Remote-ssh authority of the current window (used for user-level reads/writes). */
  readonly authority: string | undefined
  /** Layer currently being edited (project/local fall back to user without a cwd). */
  readonly scope: AgentConfigScope
  readonly layerSettings: CodexConfigLayers
  /** Effective shallow merge: local > project > user. */
  readonly effectiveSettings: CodexSettings
  /** Effective value of layers below the selected one (what project/local inherits). */
  readonly inheritedSettings: CodexSettings
  effectiveSourceOf(key: string): AgentConfigScope | undefined
  inheritedSourceOf(key: string): AgentConfigScope | undefined
  readonly authStatus: CodexAuthStatus
  /** Which credential is actually in effect, reverse-looked up from disk. */
  readonly activeAuth: AgentActiveAuth
  patch(patch: CodexSettingsPatch): Promise<void>
  reload(): Promise<void>
  reloadAuthStatus(): Promise<CodexAuthStatus>
  /** Apply the matching credential on the selected layer (user: host credential, local: layer patch; project is blocked). */
  applyAuthentication(authentication: string | undefined): Promise<void>
  /** Write config.toml `model` to the selected layer (undefined clears it). */
  setModel(model: string | undefined): Promise<void>
}

const LOGGED_OUT: CodexAuthStatus = { active: 'none', hasApiKey: false }
const NO_ACTIVE_AUTH: AgentActiveAuth = { kind: 'none' }

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

interface CodexConfigSnapshot {
  readonly layers: CodexConfigLayers
  readonly path: string
  readonly status: CodexAuthStatus
  readonly auth: AgentActiveAuth
}

export function useCodexConfig(selection?: AgentConfigSelection): UseCodexConfig {
  const service = useService<ICodexConfigService>(ICodexConfigService)
  const ai = useService<IAiModelService>(IAiModelService)
  const notification = useService(INotificationService)
  // User-level reads/writes and credentials always follow the window's host.
  const windowAuthority = useRemoteAuthority()
  const target = normalizeAgentConfigSelection(selection)
  const scope = target.scope
  const cwd = target.cwd
  const layerAuthority = target.authority

  const [layers, setLayers] = useState<CodexConfigLayers>(EMPTY_CODEX_LAYERS)
  const [loaded, setLoaded] = useState(false)
  const [configPath, setConfigPath] = useState('')
  const [authStatus, setAuthStatus] = useState<CodexAuthStatus>(LOGGED_OUT)
  const [activeAuth, setActiveAuth] = useState<AgentActiveAuth>(NO_ACTIVE_AUTH)
  const requestIdRef = useRef(0)

  const selectionKey = `${scope}\u0000${cwd ?? ''}\u0000${layerAuthority ?? ''}\u0000${windowAuthority ?? ''}`
  const selectionKeyRef = useRef(selectionKey)
  const generationRef = useRef(0)
  if (selectionKeyRef.current !== selectionKey) {
    selectionKeyRef.current = selectionKey
    generationRef.current += 1
  }
  const generation = generationRef.current

  const layerTarget = useMemo<AgentConfigLayerTarget | undefined>(() => {
    if (scope === 'user' || cwd === undefined) return undefined
    return { scope, cwd }
  }, [scope, cwd])

  const writeSelected = useCallback(
    async (patch: CodexSettingsPatch) => {
      if (layerTarget === undefined) {
        await service.patch(patch, windowAuthority)
        return
      }
      const safe = sanitizeCodexLayerPatch(patch, layerTarget.scope)
      if (safe.removedKeys.length > 0) {
        notification.notify({
          severity: Severity.Warning,
          message: localize(
            'codexSettings.customKeys.credentialReserved',
            'Credential keys are not allowed in the shared project layer. Move them to the user or local layer, or use the Authentication panel.',
          ),
        })
      }
      if (safe.patch === undefined) return
      await service.patchLayer(safe.patch, layerTarget, layerAuthority)
    },
    [service, layerTarget, layerAuthority, windowAuthority, notification],
  )

  const readSnapshot = useCallback(async (): Promise<CodexConfigSnapshot> => {
    const readLayer = (layerScope: 'project' | 'local'): Promise<CodexSettings> =>
      cwd === undefined
        ? Promise.resolve({})
        : service.readLayer({ scope: layerScope, cwd }, layerAuthority)
    const readPath = (): Promise<string> => {
      if (layerTarget === undefined) return service.configPath(windowAuthority)
      return service.configPathLayer(layerTarget, layerAuthority)
    }
    const [user, project, local, path, status, auth] = await Promise.all([
      service.read(windowAuthority),
      readLayer('project'),
      readLayer('local'),
      readPath(),
      service.readAuthStatus(windowAuthority),
      service.resolveActiveAuth(windowAuthority),
    ])
    return { layers: { user, project, local }, path, status, auth }
  }, [service, cwd, layerTarget, layerAuthority, windowAuthority])

  const applySnapshot = useCallback((snapshot: CodexConfigSnapshot) => {
    setLayers(snapshot.layers)
    setConfigPath(snapshot.path)
    setAuthStatus(snapshot.status)
    setActiveAuth(snapshot.auth)
    setLoaded(true)
  }, [])

  const refresh = useCallback(async () => {
    if (generationRef.current !== generation) return
    const requestId = ++requestIdRef.current
    const snapshot = await readSnapshot()
    if (generationRef.current !== generation || requestId !== requestIdRef.current) return
    applySnapshot(snapshot)
  }, [generation, readSnapshot, applySnapshot])

  const reload = useCallback(() => refresh(), [refresh])

  const reloadAuthStatus = useCallback(async () => {
    const status = await service.readAuthStatus(windowAuthority)
    setAuthStatus(status)
    return status
  }, [service, windowAuthority])

  useEffect(() => {
    let active = true
    const requestId = ++requestIdRef.current
    setLoaded(false)
    void (async () => {
      const snapshot = await readSnapshot()
      if (!active || generationRef.current !== generation || requestId !== requestIdRef.current) {
        return
      }
      applySnapshot(snapshot)
    })()
    // Refresh live when auth.json / config.toml (user or layer files) changes on
    // disk (e.g. once the browser OAuth flow from `codex login` completes).
    const sub = service.onDidChangeAuth(() => {
      void refresh()
    })
    return () => {
      active = false
      requestIdRef.current++
      sub.dispose()
    }
  }, [service, generation, readSnapshot, applySnapshot, refresh])

  const writeQueue = useRef<Promise<unknown>>(Promise.resolve())
  const serialize = useCallback(<T>(task: () => Promise<T>): Promise<T> => {
    const run = writeQueue.current.then(task, task)
    writeQueue.current = run.catch(() => undefined)
    return run
  }, [])

  const patch = useCallback(
    (p: CodexSettingsPatch) =>
      serialize(async () => {
        await writeSelected(p)
        await refresh()
      }),
    [serialize, writeSelected, refresh],
  )

  const resolveProviders = useCallback(async (): Promise<readonly AiResolvedProvider[]> => {
    const [entries, knowledge] = await Promise.all([ai.getProviders(), ai.getModelKnowledge()])
    return resolveProviderEntries(entries, knowledge).providers
  }, [ai])

  const applyAuthentication = useCallback(
    (authentication: string | undefined) =>
      serialize(async () => {
        if (scope === 'project') {
          notification.notify({
            severity: Severity.Warning,
            message: localize(
              'codexSettings.auth.projectWriteBlocked',
              'Credentials cannot be stored in the shared project layer. Switch to the User or Local layer to change authentication.',
            ),
          })
          return
        }
        if (scope === 'local') {
          if (layerTarget === undefined) {
            notification.notify({
              severity: Severity.Error,
              message: localize(
                'codexSettings.auth.localLayerUnavailable',
                'Local authentication requires an open workspace folder.',
              ),
            })
            return
          }
          if (authentication && authentication !== AGENT_SUBSCRIPTION_AUTH) {
            const providers = await resolveProviders()
            const derived = deriveCodexGateway(findProviderById(providers, authentication))
            if (derived === undefined) {
              notification.notify({
                severity: Severity.Error,
                message: localize(
                  'codexSettings.auth.applyGatewayError',
                  'This credential could not be applied — its provider is missing a base URL or API key.',
                ),
              })
              return
            }
            const current = await service.readLayer(layerTarget, layerAuthority)
            const existingProviders = plainRecord(current['model_providers']) ?? {}
            await service.patchLayer(
              {
                model_provider: CODEX_GATEWAY_PROVIDER_ID,
                model_providers: {
                  ...existingProviders,
                  [CODEX_GATEWAY_PROVIDER_ID]: {
                    name: derived.providerName || 'Gateway',
                    base_url: derived.baseUrl,
                    wire_api: 'responses',
                    supports_websockets: false,
                    experimental_bearer_token: derived.apiKey,
                  },
                },
              },
              layerTarget,
              layerAuthority,
            )
          } else {
            const current = await service.readLayer(layerTarget, layerAuthority)
            const existingProviders = plainRecord(current['model_providers']) ?? {}
            const remainingProviders = { ...existingProviders }
            delete remainingProviders[CODEX_GATEWAY_PROVIDER_ID]
            await service.patchLayer(
              {
                model_provider: 'openai',
                model_providers:
                  Object.keys(remainingProviders).length > 0 ? remainingProviders : null,
              },
              layerTarget,
              layerAuthority,
            )
          }
          await refresh()
          return
        }
        if (!authentication || authentication === AGENT_SUBSCRIPTION_AUTH) {
          // Clear the API key + gateway so the ChatGPT login takes over.
          const status = await service.applyCredential({ kind: 'chatgpt' }, windowAuthority)
          setAuthStatus(status)
        } else {
          const providers = await resolveProviders()
          const derived = deriveCodexGateway(findProviderById(providers, authentication))
          if (derived === undefined) {
            notification.notify({
              severity: Severity.Error,
              message: localize(
                'codexSettings.auth.applyGatewayError',
                'This credential could not be applied — its provider is missing a base URL or API key.',
              ),
            })
            return
          }
          const status = await service.applyCredential(
            { kind: 'gateway', ...derived },
            windowAuthority,
          )
          setAuthStatus(status)
        }
        await refresh()
      }),
    [
      serialize,
      scope,
      layerTarget,
      layerAuthority,
      service,
      windowAuthority,
      resolveProviders,
      notification,
      refresh,
    ],
  )

  const setModel = useCallback(
    (model: string | undefined) => patch(model !== undefined ? { model } : { model: null }),
    [patch],
  )

  const effectiveView = useMemo(() => mergeCodexLayers(layers), [layers])
  const inheritedView = useMemo(
    () => mergeCodexLayers(codexLayersBelow(layers, scope)),
    [layers, scope],
  )

  return {
    settings: layers[scope],
    loaded,
    configPath,
    authority: windowAuthority,
    scope,
    layerSettings: layers,
    effectiveSettings: effectiveView.settings,
    inheritedSettings: inheritedView.settings,
    effectiveSourceOf: effectiveView.sourceOf,
    inheritedSourceOf: inheritedView.sourceOf,
    authStatus,
    activeAuth,
    patch,
    reload,
    reloadAuthStatus,
    applyAuthentication,
    setModel,
  }
}
