/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AuthenticationPanel — the "Authentication" category. Two parts:
 *
 *   1. Authentication — the picker mirrors which credential is actually in
 *      effect, reverse-looked up from disk (`activeAuth`): a provider entry
 *      (injected as `ANTHROPIC_API_KEY` for the official endpoint, or
 *      `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL` for a gateway), or
 *      `@subscription` (the shared Claude OAuth login). The model / sub-agent
 *      model picks (each with an optional `[1m]` lane) are structured from the
 *      selected provider's candidates. A gateway credential that matches no
 *      provider entry is shown as an unattributed external credential.
 *
 *   2. Log in with Claude — the single shared OAuth login (`claude auth login`),
 *      stored in `~/.claude/.credentials.json`. Shows live status; "Use this
 *      login" switches the credential to `@subscription`.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { CheckCircle2, CircleAlert } from 'lucide-react'
import {
  INotificationService,
  Severity,
  localize,
  type AiResolvedProvider,
} from '@universe-editor/platform'
import { Button, Checkbox, Input, Select } from '@universe-editor/workbench-ui'
import { useService } from '../../useService.js'
import type {
  AgentConfigScope,
  ClaudeAuthStatus,
} from '../../../../shared/ipc/claudeConfigService.js'
import { AGENT_SUBSCRIPTION_AUTH } from '../../../../shared/ipc/claudeConfigService.js'
import { deriveClaudeAuth } from '../../../../shared/ai/providerDerivation.js'
import {
  resolveClaudeActiveAuth,
  type AgentActiveAuth,
} from '../../../../shared/ai/agentActiveAuth.js'
import { maskKey } from '../../../../shared/ai/maskKey.js'
import type { UseClaudeConfig } from './useClaudeConfig.js'
import { hasOneM } from '../../../services/acp/modelOneM.js'
import { runClaudeLogin } from './claudeLogin.js'
import { ConfigFileLink } from '../ConfigFileLink.js'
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

const API_KEY = 'ANTHROPIC_API_KEY'
const AUTH_TOKEN = 'ANTHROPIC_AUTH_TOKEN'
const BASE_URL = 'ANTHROPIC_BASE_URL'
const SUBAGENT_MODEL = 'CLAUDE_CODE_SUBAGENT_MODEL'
const AUTH_ENV_KEYS = [API_KEY, AUTH_TOKEN, BASE_URL] as const

const CLAUDE_PROTOCOL = 'anthropic-messages' as const

/** True when the layer's own env explicitly mentions any auth key (even blank). */
function hasOwnAuthEnv(settings: UseClaudeConfig['settings']): boolean {
  const env = settings.env
  if (!env) return false
  return AUTH_ENV_KEYS.some((key) => Object.prototype.hasOwnProperty.call(env, key))
}

/** The credential in effect for display, honoring the selected config layer. */
function resolveDisplayAuth(
  config: UseClaudeConfig,
  providers: readonly AiResolvedProvider[],
): AgentActiveAuth {
  if (config.scope === 'user') return config.activeAuth
  const resolved = resolveClaudeActiveAuth(config.effectiveSettings, config.authStatus, providers)
  // An explicit local shadow (all keys written, possibly blank) means the user
  // chose the subscription; surface it even when the OAuth login is absent.
  if (config.scope === 'local' && resolved.kind !== 'provider' && hasOwnAuthEnv(config.settings)) {
    return { kind: 'subscription' }
  }
  return resolved
}

function subscriptionDescription(scope: AgentConfigScope): string {
  switch (scope) {
    case 'project':
      return localize(
        'agentSettings.auth.subscription.desc.project',
        'Credentials cannot be stored in the shared project layer; authentication is inherited from User or Local.',
      )
    case 'local':
      return localize(
        'agentSettings.auth.subscription.desc.local',
        'Uses the shared Claude OAuth login below and writes empty credential env values to .claude/settings.local.json, shadowing inherited user credentials so the OAuth login is used.',
      )
    case 'user':
      return localize(
        'agentSettings.auth.subscription.desc',
        'Uses the shared Claude OAuth login below — no credential env is written.',
      )
  }
}

/** Model candidates a resolved provider declares under the agent's protocol. */
function candidateModels(provider: AiResolvedProvider | undefined): readonly string[] {
  const p = provider?.protocols.find((pr) => pr.protocol === CLAUDE_PROTOCOL)
  if (p === undefined || p.discover || p.models.length === 0) return []
  return p.models.map((m) => m.channelModel)
}

/**
 * The option list for one row: the provider's candidates, with `current` pinned
 * on top when it isn't among them. The pinned entry covers both a value from a
 * provider the user has since switched away from and one whose `[1m]` lane the
 * candidate list spells differently — either way it is the id actually in effect
 * and must stay visible and selected.
 */
function pinCurrent(candidates: readonly string[], current: string): readonly string[] {
  if (current === '' || candidates.includes(current)) return candidates
  return [current, ...candidates]
}

export function AuthenticationPanel({
  config,
  scope,
}: {
  config: UseClaudeConfig
  scope?: AgentConfigScopeState
}) {
  const { authStatus, configPath, authority } = config
  const { providers } = useProviderRegistry()
  const displayAuth = resolveDisplayAuth(config, providers)
  const pathHint =
    config.scope === 'user'
      ? localize('agentSettings.auth.path.prefix', 'Active credential stored in')
      : config.scope === 'project'
        ? localize('agentSettings.auth.path.project', 'Project settings file')
        : localize('agentSettings.auth.path.local', 'Local settings file (this machine only)')

  return (
    <div className={styles['panel']}>
      {scope && <AgentConfigScopeBar state={scope} />}

      <AuthenticationSection config={config} providers={providers} displayAuth={displayAuth} />

      <section className={styles['section']}>
        <h2 className={styles['sectionTitle']}>
          {localize('agentSettings.auth.login', 'Log in with Claude')}
        </h2>
        <LoginForm
          authStatus={authStatus}
          authority={authority}
          scope={config.scope}
          isActive={displayAuth.kind === 'subscription'}
          onUseLogin={() => void config.applyAuthentication(AGENT_SUBSCRIPTION_AUTH)}
          reloadAuthStatus={config.reloadAuthStatus}
        />
      </section>

      {configPath && (
        <div className={styles['pathHint']}>
          {pathHint}{' '}
          <ConfigFileLink path={configPath} {...(authority !== undefined ? { authority } : {})} />
        </div>
      )}
    </div>
  )
}

function AuthenticationSection({
  config,
  providers,
  displayAuth,
}: {
  config: UseClaudeConfig
  providers: readonly AiResolvedProvider[]
  displayAuth: AgentActiveAuth
}) {
  const {
    settings,
    applyAuthentication,
    setModel,
    setModelOneM,
    setSubagentModel,
    setSubagentModelOneM,
  } = config
  // The picker mirrors the credential actually in effect on disk — the entry it
  // matches, or the subscription login. A gateway credential matching no entry
  // is an external credential and stays unselected.
  const authentication =
    displayAuth.kind === 'provider' && displayAuth.providerId !== undefined
      ? displayAuth.providerId
      : displayAuth.kind === 'subscription'
        ? AGENT_SUBSCRIPTION_AUTH
        : undefined
  const external = displayAuth.kind === 'provider' && displayAuth.providerId === undefined
  // Options come from the provider actually in effect; without one the rows are
  // free-text inputs so a subscription/external setup can name any model id.
  const effectiveProvider = useMemo(
    () =>
      displayAuth.kind === 'provider' && displayAuth.providerId !== undefined
        ? providers.find((p) => p.id === displayAuth.providerId)
        : undefined,
    [displayAuth, providers],
  )
  const candidates = useMemo(() => candidateModels(effectiveProvider), [effectiveProvider])
  const hasProviderOptions = effectiveProvider !== undefined
  // The rows show the selected layer's RAW ids (what this layer writes) while
  // the layer hint explains the effective/inherited value.
  const currentModel = settings.model ?? ''
  const currentSubagent = settings.env?.[SUBAGENT_MODEL] ?? ''
  // A value the provider no longer offers must still be visible as an option,
  // not vanish while it is the one actually in effect.
  const modelOptions = useMemo(
    () => pinCurrent(candidates, currentModel),
    [candidates, currentModel],
  )
  const subagentOptions = useMemo(
    () => pinCurrent(candidates, currentSubagent),
    [candidates, currentSubagent],
  )

  const onAuthChange = useCallback(
    (value: string) => {
      void applyAuthentication(value === '' ? undefined : value)
    },
    [applyAuthentication],
  )

  return (
    <section className={styles['section']}>
      <h2 className={styles['sectionTitle']}>
        {localize('agentSettings.auth.title', 'Authentication')}
      </h2>

      <div className={styles['field']}>
        <label className={styles['label']}>
          {localize('agentSettings.auth.form.provider', 'Provider')}
        </label>
        <GatewayProviderPicker
          providers={providers}
          protocol={CLAUDE_PROTOCOL}
          value={authentication ?? ''}
          onChange={(value) => void onAuthChange(value)}
          subscriptionLabel={localize(
            'agentSettings.auth.subscription',
            'Use Claude subscription login',
          )}
          disabled={config.scope === 'project'}
        >
          {(selected) =>
            selected === undefined ? (
              authentication === AGENT_SUBSCRIPTION_AUTH ? (
                <div className={styles['desc']}>{subscriptionDescription(config.scope)}</div>
              ) : external ? null : (
                <div className={styles['desc']}>
                  {localize(
                    'agentSettings.auth.none.desc',
                    'No provider selected — the Claude OAuth login (below) is used when available.',
                  )}
                </div>
              )
            ) : (
              <ClaudeDerivationPreview resolved={selected} />
            )
          }
        </GatewayProviderPicker>
      </div>

      {config.scope === 'project' && (
        <div className={styles['desc']} data-testid="auth-scope-hint">
          {localize(
            'agentSettings.auth.scope.project.hint',
            'Credentials cannot be stored in the shared project layer — authentication is inherited. Edit credentials in User or Local.',
          )}
        </div>
      )}
      {config.scope === 'local' && (
        <div className={styles['desc']} data-testid="auth-scope-hint">
          {localize(
            'agentSettings.auth.scope.local.hint',
            'Credentials are written to .claude/settings.local.json on this machine only and are not shared. Selecting the subscription shadows inherited user credentials with empty values so the OAuth login is used.',
          )}
        </div>
      )}

      {external && (
        <div className={styles['desc']}>
          {localize(
            'agentSettings.auth.externalCredential',
            'A credential configured outside the editor is currently in effect, so its cost cannot be attributed.',
          )}
        </div>
      )}

      <ModelPicks
        config={config}
        model={currentModel}
        subagent={currentSubagent}
        modelOptions={modelOptions}
        subagentOptions={subagentOptions}
        hasProviderOptions={hasProviderOptions}
        onModel={(m) => void setModel(m || undefined)}
        onModelOneM={(v) => void setModelOneM(v)}
        onSubagent={(m) => void setSubagentModel(m || undefined)}
        onSubagentOneM={(v) => void setSubagentModelOneM(v)}
      />
    </section>
  )
}

function ModelPicks({
  config,
  model,
  subagent,
  modelOptions,
  subagentOptions,
  hasProviderOptions,
  onModel,
  onModelOneM,
  onSubagent,
  onSubagentOneM,
}: {
  config: UseClaudeConfig
  model: string
  subagent: string
  modelOptions: readonly string[]
  subagentOptions: readonly string[]
  hasProviderOptions: boolean
  onModel: (value: string) => void
  onModelOneM: (enabled: boolean) => void
  onSubagent: (value: string) => void
  onSubagentOneM: (enabled: boolean) => void
}) {
  return (
    <>
      <ModelPickRow
        label={localize('agentSettings.auth.form.model', 'Model')}
        hint="settings.model"
        value={model}
        options={modelOptions}
        emptyLabel={localize('agentSettings.auth.form.model.none', 'Use default')}
        placeholder="claude-opus-4-8"
        testIdPrefix="model"
        allowSelect={hasProviderOptions}
        onValue={onModel}
        onOneM={onModelOneM}
        layerHint={
          <AgentConfigLayerHint
            scope={config.scope}
            own={config.settings.model}
            effective={config.effectiveSettings.model}
            effectiveSource={config.effectiveSourceOf('model')}
            inherited={config.inheritedSettings.model}
            inheritedSource={config.inheritedSourceOf('model')}
          />
        }
      />
      <ModelPickRow
        label={localize('agentSettings.auth.form.subagentModel', 'Sub Agent Model')}
        hint={`env.${SUBAGENT_MODEL}`}
        value={subagent}
        options={subagentOptions}
        emptyLabel={localize('agentSettings.auth.form.subagentModel.none', 'Unset')}
        placeholder="claude-sonnet-4-6"
        testIdPrefix="subagentModel"
        allowSelect={hasProviderOptions}
        onValue={onSubagent}
        onOneM={onSubagentOneM}
        layerHint={
          <AgentConfigLayerHint
            scope={config.scope}
            own={config.settings.env?.[SUBAGENT_MODEL]}
            effective={config.effectiveSettings.env?.[SUBAGENT_MODEL]}
            effectiveSource={config.effectiveSourceOf(`env.${SUBAGENT_MODEL}`)}
            inherited={config.inheritedSettings.env?.[SUBAGENT_MODEL]}
            inheritedSource={config.inheritedSourceOf(`env.${SUBAGENT_MODEL}`)}
          />
        }
        // The pick outranks every other sub-agent model source (it sets the
        // CLI's force flag), so built-in helpers stop following the main model.
        note={localize(
          'agentSettings.auth.form.subagentModel.note',
          'Every sub agent runs this model, including built-in ones that would otherwise follow the main model. Leave it unset to let sub agents follow the main model.',
        )}
      />
    </>
  )
}

function ModelPickRow({
  label,
  hint,
  note,
  value,
  options,
  emptyLabel,
  placeholder,
  testIdPrefix,
  allowSelect,
  layerHint,
  onValue,
  onOneM,
}: {
  label: string
  hint?: string
  note?: string
  value: string
  options: readonly string[]
  emptyLabel: string
  placeholder: string
  testIdPrefix: string
  allowSelect: boolean
  layerHint?: ReactNode
  onValue: (value: string) => void
  onOneM: (enabled: boolean) => void
}) {
  // `value` is the effective id, so the suffix IS the checkbox state — there is
  // no separate flag that could disagree with it. Empty means "no pick", which
  // has no lane to toggle.
  const showOneM = value.trim() !== ''
  const oneM = hasOneM(value)
  return (
    <div className={styles['field']}>
      <label className={styles['label']}>{label}</label>
      {hint !== undefined && <span className={styles['desc']}>{hint}</span>}
      <div className={styles['modelRow']}>
        {allowSelect && options.length > 0 ? (
          <Select
            className={styles['modelControl']}
            value={value}
            options={[
              { value: '', label: emptyLabel },
              ...options.map((m) => ({ value: m, label: m })),
            ]}
            onChange={onValue}
          />
        ) : (
          <Input
            className={styles['modelControl']}
            value={value}
            placeholder={placeholder}
            onChange={(e) => onValue(e.target.value)}
          />
        )}
        {showOneM && (
          <span
            className={styles['oneMHint']}
            data-tooltip={localize(
              'agentSettings.auth.form.oneM.tip',
              'Request the 1M-token context variant — appends [1m] to the model id written to settings.json.',
            )}
          >
            <Checkbox
              checked={oneM}
              onChange={onOneM}
              label="1m"
              aria-label="1m"
              data-testid={`${testIdPrefix}-1m`}
            />
          </span>
        )}
      </div>
      {layerHint}
      {note !== undefined && <span className={styles['desc']}>{note}</span>}
    </div>
  )
}

function ClaudeDerivationPreview({ resolved }: { readonly resolved: AiResolvedProvider }) {
  const missing = missingProviderPiece(resolved, CLAUDE_PROTOCOL)
  if (missing !== undefined) return <DerivationError missing={missing} />
  const derived = deriveClaudeAuth(resolved)
  if (derived === undefined) return null
  if (derived.kind === 'apiKey') {
    return (
      <div className={styles['derivePreview']} data-testid="derivePreview">
        <div className={styles['deriveRow']}>
          <span className={styles['deriveKey']}>{API_KEY}</span>
          <span className={styles['deriveValue']}>{maskKey(derived.apiKey)}</span>
        </div>
      </div>
    )
  }
  return (
    <div className={styles['derivePreview']} data-testid="derivePreview">
      <div className={styles['deriveRow']}>
        <span className={styles['deriveKey']}>{BASE_URL}</span>
        <span className={styles['deriveValue']}>{derived.baseUrl}</span>
      </div>
      <div className={styles['deriveRow']}>
        <span className={styles['deriveKey']}>{AUTH_TOKEN}</span>
        <span className={styles['deriveValue']}>{maskKey(derived.authToken)}</span>
      </div>
    </div>
  )
}

function LoginForm({
  authStatus,
  authority,
  scope,
  isActive,
  onUseLogin,
  reloadAuthStatus,
}: {
  authStatus: ClaudeAuthStatus
  authority: string | undefined
  scope: AgentConfigScope
  isActive: boolean
  onUseLogin: () => void
  reloadAuthStatus: UseClaudeConfig['reloadAuthStatus']
}) {
  const notification = useService(INotificationService)
  const login = runClaudeLogin()
  const [refreshing, setRefreshing] = useState(false)
  const signedIn = authStatus.loggedIn && !authStatus.expired
  // Signed in but not the credential in effect ⇒ a provider credential is
  // taking precedence; offer to switch the login back to active.
  const overridden = signedIn && !isActive

  const doLogin = useCallback(
    async (kind: 'claudeai' | 'console') => {
      await login(kind)
      // The login runs in a terminal; poll once shortly after so the status row
      // reflects a freshly written ~/.claude/.credentials.json without a reopen.
      setTimeout(() => void reloadAuthStatus(), 4000)
    },
    [login, reloadAuthStatus],
  )

  const doRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      const status = await reloadAuthStatus()
      const message =
        status.loggedIn && !status.expired
          ? status.subscriptionType
            ? localize('agentSettings.auth.login.signedInPlan', 'Signed in ({plan})', {
                plan: status.subscriptionType,
              })
            : localize('agentSettings.auth.login.signedIn', 'Signed in')
          : status.loggedIn && status.expired
            ? localize('agentSettings.auth.login.expired', 'Login expired — please sign in again.')
            : localize('agentSettings.auth.login.signedOut', 'Not signed in')
      notification.notify({ severity: Severity.Info, message })
    } finally {
      setRefreshing(false)
    }
  }, [reloadAuthStatus, notification])

  const setAsCurrent = useCallback(() => {
    onUseLogin()
    notification.notify({
      severity: Severity.Info,
      message: localize('agentSettings.auth.login.activated', 'Now using your Claude login.'),
    })
  }, [onUseLogin, notification])

  return (
    <div className={styles['authForm']}>
      <div className={styles['statusRow']}>
        {authStatus.loggedIn && !authStatus.expired && (
          <span className={styles['statusOk']}>
            <CheckCircle2 size={14} strokeWidth={2} />
            {authStatus.subscriptionType
              ? localize('agentSettings.auth.login.signedInPlan', 'Signed in ({plan})', {
                  plan: authStatus.subscriptionType,
                })
              : localize('agentSettings.auth.login.signedIn', 'Signed in')}
          </span>
        )}
        {authStatus.loggedIn && authStatus.expired && (
          <span className={styles['statusWarn']}>
            <CircleAlert size={14} strokeWidth={2} />
            {localize('agentSettings.auth.login.expired', 'Login expired — please sign in again.')}
          </span>
        )}
        {!authStatus.loggedIn && (
          <span className={styles['statusMuted']}>
            {localize('agentSettings.auth.login.signedOut', 'Not signed in')}
          </span>
        )}
        <button
          type="button"
          className={styles['linkButton']}
          disabled={refreshing}
          onClick={() => void doRefresh()}
        >
          {refreshing
            ? localize('agentSettings.auth.login.refreshing', 'Refreshing…')
            : localize('agentSettings.auth.login.refresh', 'Refresh')}
        </button>
      </div>

      {overridden && (
        <div className={styles['desc']}>
          {localize(
            'agentSettings.auth.login.overridden',
            'You are signed in, but a provider credential is currently taking precedence.',
          )}
        </div>
      )}

      <div className={styles['desc']}>
        {localize(
          'agentSettings.auth.login.hint',
          'Opens a terminal and runs the Claude login flow. Follow the prompts, then start an agent session.',
        )}
      </div>
      {authority !== undefined && (
        <div className={styles['desc']}>
          {localize(
            'agentSettings.auth.login.remoteHint',
            'Runs `claude auth login` in a terminal on the remote host; requires the claude CLI on its PATH.',
          )}
        </div>
      )}
      <div className={styles['toolbar']}>
        <Button onClick={() => void doLogin('claudeai')}>
          {localize('agentSettings.auth.login.subscription', 'Log in with Claude subscription')}
        </Button>
        <Button variant="ghost" onClick={() => void doLogin('console')}>
          {localize('agentSettings.auth.login.console', 'Log in with Anthropic Console')}
        </Button>
        {overridden && scope !== 'project' && (
          <Button variant="ghost" onClick={setAsCurrent}>
            {localize('agentSettings.auth.login.setCurrent', 'Use this login')}
          </Button>
        )}
      </div>
    </div>
  )
}
