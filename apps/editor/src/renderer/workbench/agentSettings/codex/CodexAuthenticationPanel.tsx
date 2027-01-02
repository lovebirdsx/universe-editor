/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  CodexAuthenticationPanel — the "Authentication" category. Two parts:
 *
 *   1. Authentication — the picker mirrors which credential is actually in
 *      effect for the selected layer: user scope reads host `activeAuth`, while
 *      project/local resolve the effective merged config. A provider entry is a
 *      self-contained `[model_providers.codex-gateway]` block +
 *      `model_provider = "codex-gateway"`; `@subscription` is the shared ChatGPT
 *      login via auth.json. The model field always edits the raw selected layer.
 *
 *   2. Log in with ChatGPT — the single shared OAuth login (`codex login`, run via
 *      the official Codex CLI), stored in `~/.codex/auth.json`. Shows live status.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useMemo, useState } from 'react'
import { CheckCircle2, CircleAlert } from 'lucide-react'
import {
  INotificationService,
  Severity,
  localize,
  type AiResolvedProvider,
} from '@universe-editor/platform'
import { Button, Input, Select } from '@universe-editor/workbench-ui'
import { useService } from '../../useService.js'
import { AGENT_SUBSCRIPTION_AUTH } from '../../../../shared/ipc/claudeConfigService.js'
import {
  resolveCodexActiveAuth,
  type AgentActiveAuth,
} from '../../../../shared/ai/agentActiveAuth.js'
import { deriveCodexGateway } from '../../../../shared/ai/providerDerivation.js'
import { maskKey } from '../../../../shared/ai/maskKey.js'
import type { UseCodexConfig } from './useCodexConfig.js'
import { runCodexLogin } from './codexLogin.js'
import { ConfigFileLink, getSiblingConfigPath } from '../ConfigFileLink.js'
import { useProviderRegistry } from '../useProviderRegistry.js'
import {
  AgentConfigLayerHint,
  AgentConfigScopeBar,
  type AgentConfigScopeState,
} from '../AgentConfigScopeBar.js'
import {
  DerivationError,
  GatewayProviderPicker,
  missingProviderPiece,
} from '../GatewayProviderPicker.js'
import styles from '../AgentSettingsEditor.module.css'

const CODEX_PROTOCOL = 'openai-responses' as const

/** Model candidates a resolved provider declares under the agent's protocol. */
function candidateModels(provider: AiResolvedProvider | undefined): readonly string[] {
  const p = provider?.protocols.find((pr) => pr.protocol === CODEX_PROTOCOL)
  if (p === undefined || p.discover || p.models.length === 0) return []
  return p.models.map((m) => m.channelModel)
}

/**
 * The option list: the provider's candidates, with `current` pinned on top when
 * it isn't among them — the id actually in effect on disk must stay visible and
 * selected instead of vanishing.
 */
function pinCurrent(candidates: readonly string[], current: string): readonly string[] {
  if (current === '' || candidates.includes(current)) return candidates
  return [current, ...candidates]
}

export function CodexAuthenticationPanel({
  config,
  scope,
}: {
  config: UseCodexConfig
  scope?: AgentConfigScopeState
}) {
  const { providers } = useProviderRegistry()
  const layerScope = config.scope
  const { activeAuth, effectiveSettings, authStatus } = config
  const localModelProvider = config.settings.model_provider
  const effectiveAuth = useMemo<AgentActiveAuth>(() => {
    if (layerScope === 'user') return activeAuth
    const resolved = resolveCodexActiveAuth(effectiveSettings, authStatus, providers)
    // An explicit local `model_provider = "openai"` (written when picking the
    // subscription) stays visible even when the user is not logged in.
    if (layerScope === 'local' && resolved.kind !== 'provider' && localModelProvider === 'openai') {
      return { kind: 'subscription' }
    }
    return resolved
  }, [layerScope, activeAuth, effectiveSettings, authStatus, providers, localModelProvider])

  const { configPath, authority } = config
  const isUserScope = layerScope === 'user'
  // auth.json is host user-level; only the user layer has a meaningful sibling path.
  const authPath =
    isUserScope && configPath ? getSiblingConfigPath(configPath, 'auth.json') : undefined

  return (
    <div className={styles['panel']}>
      {scope && <AgentConfigScopeBar state={scope} />}

      <AuthenticationSection config={config} providers={providers} effectiveAuth={effectiveAuth} />

      <section className={styles['section']}>
        <h2 className={styles['sectionTitle']}>
          {localize('codexSettings.auth.login', 'Log in with ChatGPT')}
        </h2>
        <LoginForm config={config} effectiveAuth={effectiveAuth} />
      </section>

      {configPath && isUserScope && authPath && (
        <div className={styles['pathHint']}>
          {localize('codexSettings.auth.path.settingsPrefix', 'Settings in')}{' '}
          <ConfigFileLink path={configPath} {...(authority !== undefined ? { authority } : {})} />
          {localize('codexSettings.auth.path.credentialsPrefix', '; credentials in')}{' '}
          <ConfigFileLink
            path={authPath}
            label="auth.json"
            {...(authority !== undefined ? { authority } : {})}
          />
        </div>
      )}
      {configPath && !isUserScope && (
        <div className={styles['pathHint']}>
          {layerScope === 'local'
            ? localize('codexSettings.auth.path.localSettingsPrefix', 'Local settings in')
            : localize('codexSettings.auth.path.projectSettingsPrefix', 'Project settings in')}{' '}
          <ConfigFileLink path={configPath} {...(authority !== undefined ? { authority } : {})} />
        </div>
      )}
    </div>
  )
}

function AuthenticationSection({
  config,
  providers,
  effectiveAuth,
}: {
  config: UseCodexConfig
  providers: readonly AiResolvedProvider[]
  effectiveAuth: AgentActiveAuth
}) {
  const { settings, applyAuthentication, setModel } = config
  const layerScope = config.scope
  // The picker mirrors the credential actually in effect for this layer.
  const authentication = useMemo(
    () =>
      effectiveAuth.kind === 'provider' && effectiveAuth.providerId !== undefined
        ? effectiveAuth.providerId
        : effectiveAuth.kind === 'subscription'
          ? AGENT_SUBSCRIPTION_AUTH
          : undefined,
    [effectiveAuth],
  )
  const external = effectiveAuth.kind === 'provider' && effectiveAuth.providerId === undefined

  const resolved = useMemo(
    () =>
      authentication && authentication !== AGENT_SUBSCRIPTION_AUTH
        ? providers.find((p) => p.id === authentication)
        : undefined,
    [authentication, providers],
  )
  const candidates = useMemo(() => candidateModels(resolved), [resolved])
  // The row shows the RAW id in the selected layer — the value `setModel`
  // writes; a value the provider no longer offers stays pinned on top.
  const currentModel = settings.model ?? ''
  const modelOptions = useMemo(
    () => pinCurrent(candidates, currentModel),
    [candidates, currentModel],
  )

  const onAuthChange = useCallback(
    async (value: string) => {
      const next = value === '' ? undefined : value
      await applyAuthentication(next)
      if (next && next !== AGENT_SUBSCRIPTION_AUTH) {
        const nextCandidates = candidateModels(providers.find((p) => p.id === next))
        if (currentModel && !nextCandidates.includes(currentModel)) await setModel(undefined)
      }
    },
    [applyAuthentication, setModel, providers, currentModel],
  )

  const subscriptionDescription =
    layerScope === 'local'
      ? localize(
          'codexSettings.auth.subscription.desc.local',
          'Uses the shared ChatGPT login below on this machine and writes local `model_provider = "openai"`, bypassing inherited user gateway credentials.',
        )
      : layerScope === 'project'
        ? localize(
            'codexSettings.auth.subscription.desc.project',
            'Inherited from the User or Local layer — the built-in openai provider runs on the shared ChatGPT login.',
          )
        : localize(
            'codexSettings.auth.subscription.desc',
            'Uses the shared ChatGPT login below — the built-in openai provider runs on the OAuth tokens.',
          )

  return (
    <section className={styles['section']}>
      <h2 className={styles['sectionTitle']}>
        {localize('codexSettings.auth.title', 'Authentication')}
      </h2>

      <div className={styles['field']}>
        <label className={styles['label']}>
          {localize('codexSettings.auth.form.provider', 'Provider')}
        </label>
        <GatewayProviderPicker
          providers={providers}
          protocol={CODEX_PROTOCOL}
          value={authentication ?? ''}
          onChange={(value) => void onAuthChange(value)}
          disabled={layerScope === 'project'}
          subscriptionLabel={localize(
            'codexSettings.auth.subscription',
            'Use ChatGPT subscription login',
          )}
        >
          {(selected) =>
            selected === undefined ? (
              external ? null : (
                <div className={styles['desc']}>{subscriptionDescription}</div>
              )
            ) : (
              <CodexDerivationPreview resolved={selected} />
            )
          }
        </GatewayProviderPicker>
        {layerScope === 'project' && (
          <div className={styles['desc']}>
            {localize(
              'codexSettings.auth.projectLayer.hint',
              'Credentials cannot be stored in the shared project layer. Authentication is inherited — edit it in the User or Local layer.',
            )}
          </div>
        )}
        {layerScope === 'local' && (
          <div className={styles['desc']}>
            {localize(
              'codexSettings.auth.localLayer.hint',
              'Credentials are written to `.codex/config.local.toml` — this machine only, editor-only, not shared. Choosing the subscription rewrites local `model_provider = "openai"` so inherited user gateway credentials are bypassed.',
            )}
          </div>
        )}
      </div>

      <div className={styles['field']}>
        <label className={styles['label']}>
          {localize('codexSettings.auth.form.model', 'Model')}
        </label>
        {modelOptions.length > 0 ? (
          <Select
            value={currentModel}
            options={[
              {
                value: '',
                label: localize('codexSettings.auth.form.model.none', 'Use default'),
              },
              ...modelOptions.map((m) => ({ value: m, label: m })),
            ]}
            onChange={(v) => void setModel(v || undefined)}
          />
        ) : (
          <Input
            value={currentModel}
            placeholder="gpt-5.5"
            onChange={(e) => void setModel(e.target.value || undefined)}
          />
        )}
        <AgentConfigLayerHint
          scope={config.scope}
          own={config.settings.model}
          effective={config.effectiveSettings.model}
          effectiveSource={config.effectiveSourceOf('model')}
          inherited={config.inheritedSettings.model}
          inheritedSource={config.inheritedSourceOf('model')}
        />
      </div>

      {external && (
        <div className={styles['desc']}>
          {localize(
            'codexSettings.auth.externalCredential',
            'A credential configured outside the editor is currently in effect, so its cost cannot be attributed.',
          )}
        </div>
      )}
    </section>
  )
}

function CodexDerivationPreview({ resolved }: { readonly resolved: AiResolvedProvider }) {
  const missing = missingProviderPiece(resolved, CODEX_PROTOCOL)
  if (missing !== undefined) return <DerivationError missing={missing} />
  const derived = deriveCodexGateway(resolved)
  if (derived === undefined) return null
  return (
    <div className={styles['derivePreview']} data-testid="derivePreview">
      <div className={styles['deriveRow']}>
        <span className={styles['deriveKey']}>name</span>
        <span className={styles['deriveValue']}>{derived.providerName}</span>
      </div>
      <div className={styles['deriveRow']}>
        <span className={styles['deriveKey']}>base_url</span>
        <span className={styles['deriveValue']}>{derived.baseUrl}</span>
      </div>
      <div className={styles['deriveRow']}>
        <span className={styles['deriveKey']}>experimental_bearer_token</span>
        <span className={styles['deriveValue']}>{maskKey(derived.apiKey)}</span>
      </div>
    </div>
  )
}

function LoginForm({
  config,
  effectiveAuth,
}: {
  config: UseCodexConfig
  effectiveAuth: AgentActiveAuth
}) {
  const notification = useService(INotificationService)
  const login = runCodexLogin()
  const { authStatus, reloadAuthStatus, applyAuthentication } = config
  const layerScope = config.scope
  const chatgpt = authStatus.chatgpt
  const signedIn = !!chatgpt && !chatgpt.expired
  // ChatGPT is actually in effect only when the layer-effective auth is the
  // subscription (a gateway provider overrides it even while signed in).
  const chatgptActive = effectiveAuth.kind === 'subscription'
  const overridden = signedIn && !chatgptActive
  const canWriteAuth = layerScope !== 'project'
  const [refreshing, setRefreshing] = useState(false)

  const doRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      const status = await reloadAuthStatus()
      const cg = status.chatgpt
      const message =
        cg && !cg.expired
          ? cg.planType
            ? localize('codexSettings.auth.login.signedInPlan', 'Signed in ({plan})', {
                plan: cg.planType,
              })
            : localize('codexSettings.auth.login.signedIn', 'Signed in')
          : cg?.expired
            ? localize('codexSettings.auth.login.expired', 'Login expired — please sign in again.')
            : localize('codexSettings.auth.login.signedOut', 'Not signed in')
      notification.notify({ severity: Severity.Info, message })
    } finally {
      setRefreshing(false)
    }
  }, [reloadAuthStatus, notification])

  const doLogin = useCallback(async () => {
    await login()
    // The login runs in a terminal and rewrites ~/.codex/auth.json with a
    // ChatGPT token block. Once a fresh login takes effect, switch the selection
    // to it so it is actually used instead of a lingering gateway provider.
    setTimeout(() => {
      void (async () => {
        const status = await reloadAuthStatus()
        if (status.chatgpt && !status.chatgpt.expired && layerScope !== 'project') {
          await applyAuthentication(AGENT_SUBSCRIPTION_AUTH)
        }
      })()
    }, 4000)
  }, [login, reloadAuthStatus, applyAuthentication, layerScope])

  const setAsCurrent = useCallback(async () => {
    await applyAuthentication(AGENT_SUBSCRIPTION_AUTH)
    notification.notify({
      severity: Severity.Info,
      message: localize('codexSettings.auth.login.activated', 'Now using your ChatGPT login.'),
    })
  }, [applyAuthentication, notification])

  return (
    <div className={styles['authForm']}>
      <div className={styles['statusRow']}>
        {signedIn && (
          <span className={styles['statusOk']}>
            <CheckCircle2 size={14} strokeWidth={2} />
            {chatgpt?.planType
              ? localize('codexSettings.auth.login.signedInPlan', 'Signed in ({plan})', {
                  plan: chatgpt.planType,
                })
              : localize('codexSettings.auth.login.signedIn', 'Signed in')}
          </span>
        )}
        {chatgpt?.expired && (
          <span className={styles['statusWarn']}>
            <CircleAlert size={14} strokeWidth={2} />
            {localize('codexSettings.auth.login.expired', 'Login expired — please sign in again.')}
          </span>
        )}
        {!chatgpt && (
          <span className={styles['statusMuted']}>
            {localize('codexSettings.auth.login.signedOut', 'Not signed in')}
          </span>
        )}
        <button
          type="button"
          className={styles['linkButton']}
          disabled={refreshing}
          onClick={() => void doRefresh()}
        >
          {refreshing
            ? localize('codexSettings.auth.login.refreshing', 'Refreshing…')
            : localize('codexSettings.auth.login.refresh', 'Refresh')}
        </button>
      </div>

      {overridden && (
        <div className={styles['desc']}>
          {localize(
            'codexSettings.auth.login.overridden',
            'You are signed in, but a provider credential is currently taking precedence.',
          )}
        </div>
      )}

      <div className={styles['desc']}>
        {localize(
          'codexSettings.auth.login.hint',
          'Opens a terminal and runs `codex login` (requires the official Codex CLI on your PATH). Follow the prompts, then start an agent session.',
        )}
      </div>
      <div className={styles['toolbar']}>
        <Button onClick={() => void doLogin()}>
          {localize('codexSettings.auth.login.start', 'Log in with ChatGPT')}
        </Button>
        {overridden && canWriteAuth && (
          <Button variant="ghost" onClick={() => void setAsCurrent()}>
            {localize('codexSettings.auth.login.setCurrent', 'Use this login')}
          </Button>
        )}
      </div>
    </div>
  )
}
