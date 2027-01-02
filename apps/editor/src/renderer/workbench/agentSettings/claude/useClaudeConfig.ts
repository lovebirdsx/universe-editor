/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  React hook over IClaudeConfigService: loads the user / project / local
 *  layers (`~/.claude/settings.json`, `<cwd>/.claude/settings.json`,
 *  `<cwd>/.claude/settings.local.json`), exposes the raw selected layer plus the
 *  effective merged view, and writes through to the selected layer. Active auth
 *  (`activeAuth`) is host user-level; project/local effective auth is derived
 *  from the layer stack by callers.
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
  IClaudeConfigService,
  type AgentConfigLayerTarget,
  type AgentConfigScope,
  type ClaudeAuthStatus,
  type ClaudeSettings,
  type ClaudeSettingsPatch,
} from '../../../../shared/ipc/claudeConfigService.js'
import type { AgentActiveAuth } from '../../../../shared/ai/agentActiveAuth.js'
import { deriveClaudeAuth, findProviderById } from '../../../../shared/ai/providerDerivation.js'
import { stripOneM, withOneM } from '../../../services/acp/modelOneM.js'
import {
  EMPTY_CLAUDE_LAYERS,
  claudeLayersBelow,
  mergeClaudeLayers,
  normalizeAgentConfigSelection,
  type AgentConfigSelection,
  type ClaudeConfigLayers,
} from '../agentConfigLayers.js'
import { useService } from '../../useService.js'
import { useRemoteAuthority } from '../../useRemoteAuthority.js'

export interface UseClaudeConfig {
  /** Raw settings of the currently selected layer. */
  readonly settings: ClaudeSettings
  readonly loaded: boolean
  readonly configPath: string
  /** Remote-ssh authority of the current window (used for user-level reads/writes). */
  readonly authority: string | undefined
  /** Layer currently being edited (project/local fall back to user without a cwd). */
  readonly scope: AgentConfigScope
  readonly layerSettings: ClaudeConfigLayers
  /** Effective merged view: local > project > user, env key-by-key, models union. */
  readonly effectiveSettings: ClaudeSettings
  /** Effective value of layers below the selected one (what project/local inherits). */
  readonly inheritedSettings: ClaudeSettings
  effectiveSourceOf(key: string): AgentConfigScope | undefined
  inheritedSourceOf(key: string): AgentConfigScope | undefined
  readonly authStatus: ClaudeAuthStatus
  /** Host user-level credential actually in effect, reverse-looked up from disk. */
  readonly activeAuth: AgentActiveAuth
  /** Effective `env.CLAUDE_CODE_SUBAGENT_MODEL`, the sub-agent model in effect. */
  readonly subagentModelEnv: string | undefined
  patch(patch: ClaudeSettingsPatch): Promise<void>
  reload(): Promise<void>
  reloadAuthStatus(): Promise<ClaudeAuthStatus>
  /**
   * Inject/clear the matching credential env on the selected layer: user patches
   * the host file (null deletes the other keys), local writes all three keys
   * (explicit shadow), project refuses because credentials must not be shared.
   */
  applyAuthentication(authentication: string | undefined): Promise<void>
  /** Write `settings.model` verbatim to the selected layer (undefined/empty clears it). */
  setModel(model: string | undefined): Promise<void>
  /** Add/remove the `[1m]` lane on the current `settings.model`. */
  setModelOneM(enabled: boolean): Promise<void>
  /** Write `env.CLAUDE_CODE_SUBAGENT_MODEL` verbatim to the selected layer. */
  setSubagentModel(model: string | undefined): Promise<void>
  /** Add/remove the `[1m]` lane on the current sub-agent model env. */
  setSubagentModelOneM(enabled: boolean): Promise<void>
}

const LOGGED_OUT: ClaudeAuthStatus = { loggedIn: false, expired: false }
const NO_ACTIVE_AUTH: AgentActiveAuth = { kind: 'none' }

const API_KEY = 'ANTHROPIC_API_KEY'
const AUTH_TOKEN = 'ANTHROPIC_AUTH_TOKEN'
const BASE_URL = 'ANTHROPIC_BASE_URL'
const SUBAGENT_MODEL = 'CLAUDE_CODE_SUBAGENT_MODEL'
const SUBAGENT_MODEL_FORCE = 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE'
const CREDENTIAL_ENV_KEYS = new Set([API_KEY, AUTH_TOKEN, BASE_URL])

/** Credentials must never leak into the shared project layer. */
function stripCredentialEnv(patch: ClaudeSettingsPatch): ClaudeSettingsPatch | undefined {
  if (!patch.env) return patch
  const entries = Object.entries(patch.env)
  const kept = entries.filter(([key]) => !CREDENTIAL_ENV_KEYS.has(key))
  if (kept.length === entries.length) return patch
  const next: ClaudeSettingsPatch = { ...patch }
  if (kept.length > 0) {
    next.env = Object.fromEntries(kept)
  } else {
    delete next.env
  }
  return Object.keys(next).length > 0 ? next : undefined
}

interface ClaudeConfigSnapshot {
  readonly layers: ClaudeConfigLayers
  readonly path: string
  readonly status: ClaudeAuthStatus
  readonly auth: AgentActiveAuth
}

export function useClaudeConfig(selection?: AgentConfigSelection): UseClaudeConfig {
  const service = useService<IClaudeConfigService>(IClaudeConfigService)
  const ai = useService<IAiModelService>(IAiModelService)
  const notification = useService(INotificationService)
  // User-level reads/writes and credentials always follow the window's host.
  const windowAuthority = useRemoteAuthority()
  const target = normalizeAgentConfigSelection(selection)
  const scope = target.scope
  const cwd = target.cwd
  const layerAuthority = target.authority

  const [layers, setLayers] = useState<ClaudeConfigLayers>(EMPTY_CLAUDE_LAYERS)
  const [loaded, setLoaded] = useState(false)
  const [configPath, setConfigPath] = useState('')
  const [authStatus, setAuthStatus] = useState<ClaudeAuthStatus>(LOGGED_OUT)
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

  const readSelected = useCallback(async (): Promise<ClaudeSettings> => {
    if (layerTarget === undefined) return service.read(windowAuthority)
    return service.readLayer(layerTarget, layerAuthority)
  }, [service, layerTarget, layerAuthority, windowAuthority])

  const writeSelected = useCallback(
    async (patch: ClaudeSettingsPatch) => {
      if (layerTarget === undefined) {
        await service.patch(patch, windowAuthority)
        return
      }
      const safe = layerTarget.scope === 'project' ? stripCredentialEnv(patch) : patch
      if (safe === undefined) return
      await service.patchLayer(safe, layerTarget, layerAuthority)
    },
    [service, layerTarget, layerAuthority, windowAuthority],
  )

  const readSnapshot = useCallback(async (): Promise<ClaudeConfigSnapshot> => {
    const readLayer = (layerScope: 'project' | 'local'): Promise<ClaudeSettings> =>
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

  const applySnapshot = useCallback((snapshot: ClaudeConfigSnapshot) => {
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
    // Refresh live when any settings / credentials file changes on disk (the
    // CLI's `claude auth login`, another window, or a hand edit) instead of
    // trusting a stale snapshot.
    const sub = service.onDidChangeConfig(() => {
      void refresh()
    })
    return () => {
      active = false
      requestIdRef.current++
      sub.dispose()
    }
  }, [service, generation, readSnapshot, applySnapshot, refresh])

  // Every writer here is a read-modify-write across an IPC round-trip, so two
  // controls changed in quick succession would both read the same pre-write
  // state and the later write would clobber the earlier one (toggle `1m` right
  // after picking a model → the pick is composed against the old id).
  // Serializing the whole section is the fix.
  const writeQueue = useRef<Promise<unknown>>(Promise.resolve())
  const serialize = useCallback(<T>(task: () => Promise<T>): Promise<T> => {
    const run = writeQueue.current.then(task, task)
    writeQueue.current = run.catch(() => undefined)
    return run
  }, [])

  const patch = useCallback(
    (p: ClaudeSettingsPatch) =>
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
              'agentSettings.auth.project.readOnly',
              'Credentials cannot be stored in the shared project layer. Edit them in User or Local instead.',
            ),
          })
          return
        }
        if (scope === 'local') {
          if (layerTarget === undefined) return
          const writeLocal = (env: Record<string, string>) =>
            service.patchLayer({ env }, layerTarget, layerAuthority)
          if (!authentication || authentication === AGENT_SUBSCRIPTION_AUTH) {
            await writeLocal({ [API_KEY]: '', [AUTH_TOKEN]: '', [BASE_URL]: '' })
            await refresh()
            return
          }
          const providers = await resolveProviders()
          const derived = deriveClaudeAuth(findProviderById(providers, authentication))
          if (derived === undefined) {
            notification.notify({
              severity: Severity.Error,
              message: localize(
                'agentSettings.auth.applyGatewayError',
                'This credential could not be applied — its provider is missing a base URL or API key.',
              ),
            })
            return
          }
          // Every auth key is written so the local layer shadows inherited user
          // credentials: picked values win, the other two are blanked out.
          if (derived.kind === 'apiKey') {
            await writeLocal({
              [API_KEY]: derived.apiKey,
              [AUTH_TOKEN]: '',
              [BASE_URL]: '',
            })
          } else {
            await writeLocal({
              [AUTH_TOKEN]: derived.authToken,
              [BASE_URL]: derived.baseUrl,
              [API_KEY]: '',
            })
          }
          await refresh()
          return
        }
        const writeUserPatch = (p: ClaudeSettingsPatch) => service.patch(p, windowAuthority)
        if (!authentication || authentication === AGENT_SUBSCRIPTION_AUTH) {
          await writeUserPatch({ env: { [API_KEY]: null, [AUTH_TOKEN]: null, [BASE_URL]: null } })
          setActiveAuth(await service.resolveActiveAuth(windowAuthority))
          await refresh()
          return
        }
        const providers = await resolveProviders()
        const derived = deriveClaudeAuth(findProviderById(providers, authentication))
        if (derived === undefined) {
          notification.notify({
            severity: Severity.Error,
            message: localize(
              'agentSettings.auth.applyGatewayError',
              'This credential could not be applied — its provider is missing a base URL or API key.',
            ),
          })
          return
        }
        if (derived.kind === 'apiKey') {
          await writeUserPatch({
            env: { [API_KEY]: derived.apiKey, [AUTH_TOKEN]: null, [BASE_URL]: null },
          })
        } else {
          await writeUserPatch({
            env: { [AUTH_TOKEN]: derived.authToken, [BASE_URL]: derived.baseUrl, [API_KEY]: null },
          })
        }
        setActiveAuth(await service.resolveActiveAuth(windowAuthority))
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

  /**
   * Write one model pick into the selected layer. `resolve` receives the id as
   * it currently stands ON DISK — read inside the write queue, not from React
   * state — so a lane toggle can never compose against a value that another
   * writer, another panel instance, or an external edit already superseded.
   */
  const applyModelPick = useCallback(
    (which: 'model' | 'subagentModel', resolve: (current: string) => string) =>
      serialize(async () => {
        const onDisk = await readSelected()
        const current =
          which === 'model' ? onDisk.model : (onDisk.env?.[SUBAGENT_MODEL] as string | undefined)
        const next = resolve(current ?? '').trim()
        const effective = next === '' ? null : next
        // Patch only the keys this pick owns — the credential env the
        // authentication choice injected, and every other key, stay untouched.
        if (which === 'model') {
          await writeSelected({ model: effective })
        } else {
          // The sub-agent pick owns a pair: the model, plus the CLI's force
          // flag. Since CLI 2.1.28x an agent definition's own `model` outranks
          // `CLAUDE_CODE_SUBAGENT_MODEL` — the built-in Explore/Plan pin
          // `model: "inherit"` and would quietly run the session model instead
          // of this setting. The flag is what makes the pick win; the two keys
          // are written and cleared together.
          await writeSelected({
            env: {
              [SUBAGENT_MODEL]: effective,
              [SUBAGENT_MODEL_FORCE]: effective ? '1' : null,
            },
          })
        }
        await refresh()
      }),
    [serialize, readSelected, writeSelected, refresh],
  )

  const setModel = useCallback(
    (model: string | undefined) => applyModelPick('model', () => model ?? ''),
    [applyModelPick],
  )

  const setModelOneM = useCallback(
    (enabled: boolean) =>
      applyModelPick('model', (current) => withOneM(stripOneM(current), enabled)),
    [applyModelPick],
  )

  const setSubagentModel = useCallback(
    (model: string | undefined) => applyModelPick('subagentModel', () => model ?? ''),
    [applyModelPick],
  )

  const setSubagentModelOneM = useCallback(
    (enabled: boolean) =>
      applyModelPick('subagentModel', (current) => withOneM(stripOneM(current), enabled)),
    [applyModelPick],
  )

  const effectiveView = useMemo(() => mergeClaudeLayers(layers), [layers])
  const inheritedView = useMemo(
    () => mergeClaudeLayers(claudeLayersBelow(layers, scope)),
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
    subagentModelEnv: effectiveView.settings.env?.[SUBAGENT_MODEL],
    patch,
    reload,
    reloadAuthStatus,
    applyAuthentication,
    setModel,
    setModelOneM,
    setSubagentModel,
    setSubagentModelOneM,
  }
}
