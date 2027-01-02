/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Single source of truth for the custom ACP ext-method names and `_meta` stamps
 *  the editor shares with the agent forks (vendor/claude-agent-acp,
 *  vendor/codex-acp). These strings are duplicated verbatim in each fork's source
 *  and were previously kept in sync by hand-written "keep both in sync" comments
 *  with zero automated verification.
 *
 *  Collecting them here lets the cross-repo contract test
 *  (__tests__/acpForkContract.integration.test.ts) assert the wire shape against
 *  the REAL fork dist, so a drift on either side fails CI instead of silently
 *  breaking chat features. Production code re-exports the individual names from
 *  acpSessionModel.ts / acpSessionService.ts for readability; those re-exports and
 *  this table are asserted equal by the contract test, so there is exactly one
 *  authoritative definition.
 *--------------------------------------------------------------------------------------------*/

/**
 * The custom ACP ext-methods / notifications shared with the agent forks.
 * Direction annotates who initiates the JSON-RPC call:
 *  - `client->agent`: the editor calls the fork (request/response).
 *  - `agent->client`: the fork calls the editor (surfaced on the client handler).
 *
 * (AskUserQuestion used to live here as `universe-editor/ask_user_question`;
 * it moved to the standard UNSTABLE elicitation channel once the editor
 * declared `elicitation.form`. The forks keep their ext-method fallback for
 * other clients — the editor no longer does.)
 */
export const ACP_EXT_METHODS = {
  /** client->agent request: persist an AI-generated session title (renameSession). */
  setSessionTitle: 'universe-editor/set_session_title',
  /** client->agent request: rewind a session to a user message (files + history). */
  rewindSession: 'universe-editor/rewind_session',
  /**
   * client->agent request: read the official-subscription usage snapshot
   * (claude.ai OAuth rate-limit windows / ChatGPT plan rate limits). Both forks
   * implement it and return their vendor-native shape; the editor normalizes.
   * An agent authenticating with an API key / gateway answers with a payload
   * that normalizes to "not a subscription", which is a normal outcome — the
   * indicator then falls back to the gateway spend readout (claude only).
   */
  subscriptionUsage: 'universe-editor/subscription_usage',
  /**
   * client->agent request: redeem one rate-limit reset credit (codex only —
   * claude has no equivalent). Params `{ idempotencyKey }`; the backend picks
   * the next available credit. Retrying a transient failure MUST reuse the same
   * key, otherwise the retry burns a second credit.
   */
  consumeResetCredit: 'universe-editor/consume_reset_credit',
  /** agent->client notification: context-compaction lifecycle (start/success/failed). */
  compaction: '_universe/compaction',
  /** agent->client notification: wedged-session resurrection lifecycle (start/success/failed). */
  sessionResurrection: '_universe/sessionResurrection',
  /**
   * agent->client notification: content-free proof of life (codex fork's
   * liveness probe). The SDK zod-validates session/update against the
   * SessionUpdate union — a private variant there is rejected before reaching
   * any handler, so the ping travels as a custom notification instead. Params:
   * `{ sessionId }`; the editor only resets the stall watchdog's silence
   * window, no timeline entry.
   */
  livenessPing: '_universe/liveness_ping',
  /**
   * agent->client notification: background-activity snapshot. When a turn ends
   * with `run_in_background` tasks still in flight the prompt RPC settles while
   * work continues, so the fork reports `{ sessionId, backgroundTasks,
   * autonomousTurn }` — the editor keeps the session visibly active instead of
   * declaring it idle. `autonomousTurn` marks a follow-up turn (started by a
   * task-completion wakeup) that occupies no prompt RPC; it must count as
   * running. Value-deduplicated by the fork; a forced snapshot follows
   * session/load and session/resume.
   */
  backgroundActivity: '_universe/background_activity',
  /**
   * agent->client notification: MCP server startup outcome (codex fork). The
   * editor seeds every configured server as `pending` in the MCP panel; claude
   * refreshes it from the SDK system-init passthrough, codex has no equivalent
   * so its fork forwards the startup result — ready servers included, which
   * the startup-failure tool_call cards never mention. Params:
   * `{ sessionId, servers: Array<{ name, status }> }` with status one of
   * `connected` | `failed` | `cancelled`.
   */
  mcpServerStatus: '_universe/mcp_server_status',
  /** agent->client notification: raw Claude SDK message passthrough (init snapshot). */
  sdkMessage: '_claude/sdkMessage',
} as const

export type AcpExtMethodName = (typeof ACP_EXT_METHODS)[keyof typeof ACP_EXT_METHODS]

/**
 * `_meta` capability keys the editor stamps onto handshake / session requests
 * that the forks read. The contract test asserts the forks still honour these.
 */
export const ACP_META_KEYS = {
  /** session/new + session/load _meta asking the fork to emit raw SDK init message. */
  emitRawSdkMessages: 'claudeCode.emitRawSDKMessages',
  /**
   * session/load + session/resume _meta carrying the editor's per-session model
   * memory (the user's in-session pick, context-lane spelling intact, e.g.
   * "claude-fable-5[1m]"). A resume restores the bare API name from the
   * transcript — dropping "[1m]" and clamping the effective window to 200k —
   * so the fork re-asserts this remembered spelling on load.
   */
  resumeModel: 'claudeCode.resumeModel',
  /**
   * session/new + session/load + session/resume top-level _meta carrying extra
   * model ids the fork should append to its own catalogue (`string[]`).
   *
   * Both forks build their Model picker from a vendor catalogue that cannot know
   * about gateway models, and both reject a `set_config_option` value outside the
   * advertised options — so without this the in-session Model dropdown is unusable
   * for anyone on a gateway. The editor already knows the answer from
   * `aiSettings.json`'s `providers[].protocolMap`; this forwards it. Deliberately
   * top-level (not under `claudeCode`) because both forks read it.
   *
   * Append semantics, not replace: the fork's own catalogue and the native CLI's
   * picker are unaffected.
   */
  extraModels: 'extraModels',
  /**
   * session/new + session/load + session/resume top-level _meta carrying an
   * addition to the claude fork's preset system prompt (`{ append: string }`).
   *
   * ONLY the claude fork reads it (the codex fork ignores unknown keys). The
   * object form is mandatory: a bare string REPLACES the claude_code preset.
   * The value is also part of the fork's session fingerprint, so every load /
   * resume / reconnect of the same session must send the exact same bytes — the
   * fork otherwise tears the session down and rebuilds it without the append.
   */
  systemPrompt: 'systemPrompt',
  /**
   * session/new + session/load + session/resume top-level _meta carrying the
   * reasoning-effort levels the editor knows for each extra model
   * (`Array<{ id, effortLevels: string[] }>`). Parallels `extraModels` — both
   * forks read it top-level — but keeps the effort capability bit that the
   * flat `string[]` above cannot express. A gateway model (acme-chat-pro)
   * whose `supportsReasoningEffort` the editor declares in `aiSettings.json`
   * then lights up the session config bar's effort selector; without it the
   * fork's own catalogue has no effort info and the selector stays hidden.
   */
  extraModelEffort: 'extraModelEffort',
  /**
   * session/new + session/load + session/resume top-level _meta carrying the
   * context window (in tokens) the editor resolved for the CURRENT model — a
   * single number, not a map. Only the codex fork reads it: it overrides codex's
   * built-in fallback (272K) for a gateway model whose id is absent from codex's
   * registry, so the model's context is managed at its true size and the per-turn
   * "metadata not found" warning stops mattering. Injected per-session (via
   * thread config, not config.toml) to avoid breaking auto-compaction token
   * counting. The editor pre-resolves a single value because the fork cannot know
   * the active model id at config-assembly time. The claude fork ignores this key.
   */
  modelContextWindow: 'modelContextWindow',
  /**
   * session/new + session/load + session/resume RESPONSE _meta (under `codex`)
   * where the codex fork reports whether the model the session actually runs came
   * from its OWN catalogue (app-server `model/list`) rather than from the
   * `extraModels` we injected.
   *
   * Nested, not the flat `'codex.modelKnownInCatalog'` the other entries here
   * would suggest — the two are different wire shapes, and only
   * {@link readCodexModelKnownInCatalog} (which consumes these two segments)
   * should reach for it.
   *
   * This is the only authoritative answer to "does codex know this model's context
   * window", and the editor cannot derive it: `configOptions` presents catalogue
   * and injected entries identically, and the reported window is indistinguishable
   * from codex's 272K fallback. Our own model knowledge base is NOT a substitute —
   * it is routinely behind OpenAI's releases, and treating a gap in it as "codex
   * doesn't know either" is exactly how an official model gets falsely reported as
   * unknown.
   */
  codexNamespace: 'codex',
  modelKnownInCatalog: 'modelKnownInCatalog',
  /**
   * session/new + session/load + session/resume + session/fork `_meta.codex.localConfig`
   * carrying `<cwd>/.codex/config.local.toml` (the editor-managed personal
   * project layer the native Codex CLI never reads) as a plain JSON object.
   * Only the codex fork consumes it; the claude fork ignores it.
   */
  localConfig: 'localConfig',
  /** usage_update _meta carrying the per-model cost breakdown. */
  modelBreakdown: '_universe/modelBreakdown',
  /** tool_call_update _meta carrying per-sub-agent token tally. */
  subagentStats: '_universe/subagentStats',
} as const

/**
 * Key under `initialize` → `agentCapabilities._meta` where a fork advertises which
 * `universe-editor/*` ext-capabilities it implements. Replaces the old hardcoded
 * `agentId === 'claude-code'|'codex'` white-list: any agent (including user-defined
 * ones) that declares the capability lights up the affordance. The forks copy this
 * literal verbatim; the contract test asserts both sides agree.
 */
export const ACP_CAPABILITIES_META_KEY = 'universe-editor/capabilities'

/**
 * Read {@link ACP_META_KEYS.modelKnownInCatalog} off a session/new, session/load
 * or session/resume response `_meta`.
 *
 * `undefined` means the fork said nothing — an older or not-yet-rebuilt
 * `vendor/codex-acp` dist. Callers MUST treat that as "unknown", never as
 * `false`: the field is the only thing that can clear the "context window
 * unknown" warning, and a fork that predates it deserves the pre-existing
 * behaviour rather than a warning it cannot silence.
 */
export function readCodexModelKnownInCatalog(meta: unknown): boolean | undefined {
  const codex = (meta as Record<string, unknown> | null | undefined)?.[ACP_META_KEYS.codexNamespace]
  const value = (codex as Record<string, unknown> | null | undefined)?.[
    ACP_META_KEYS.modelKnownInCatalog
  ]
  return typeof value === 'boolean' ? value : undefined
}

/** Plain JSON-object check for `_meta` payloads (rejects null/arrays/primitives). */
export function isPlainMetaObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Read {@link ACP_META_KEYS.localConfig} off a handshake `_meta`
 * (`_meta.codex.localConfig`). Absent or malformed values return `undefined` —
 * a bad payload must never fail session creation.
 */
export function readCodexLocalConfigMeta(meta: unknown): Record<string, unknown> | undefined {
  const codex = isPlainMetaObject(meta) ? meta[ACP_META_KEYS.codexNamespace] : undefined
  if (!isPlainMetaObject(codex)) return undefined
  const value = codex[ACP_META_KEYS.localConfig]
  return isPlainMetaObject(value) ? value : undefined
}

/**
 * Stamp the codex local-config layer onto a handshake `_meta`. Keeps every
 * existing field; an explicit `_meta.codex.localConfig` already present wins,
 * and empty/malformed payloads are ignored.
 */
export function withCodexLocalConfigMeta(
  meta: Record<string, unknown>,
  localConfig: unknown,
): Record<string, unknown> {
  if (!isPlainMetaObject(localConfig) || Object.keys(localConfig).length === 0) return meta
  const existing = meta[ACP_META_KEYS.codexNamespace]
  const codex = isPlainMetaObject(existing) ? existing : {}
  if (codex[ACP_META_KEYS.localConfig] !== undefined) return meta
  return {
    ...meta,
    [ACP_META_KEYS.codexNamespace]: {
      ...codex,
      [ACP_META_KEYS.localConfig]: localConfig,
    },
  }
}

/**
 * Key under `initialize` → `clientCapabilities._meta` the editor stamps so both
 * agent forks expose the work of a sub-agent:
 * - claude forwards sub-agent text/thinking chunks (each tagged
 *   `_meta.claudeCode.parentToolUseId`, mounted as children of the parent Task
 *   card); without it those chunks are stripped, while tool calls always pass
 *   through regardless.
 * - codex marks its `subAgentActivity` cards with `_meta.codex.subagent` and
 *   forwards the work of a direct child thread tagged
 *   `_meta.codex.parentToolCallId` (it has no native subagent sessions for this
 *   client). A client without the key keeps the flat representation.
 * Both forks copy this literal verbatim.
 */
export const SUBAGENT_TRANSCRIPT_CAPABILITY = 'subagent-transcript'

/**
 * Shape of `agentCapabilities._meta['universe-editor/capabilities']`. All fields
 * optional — an agent that omits `rewind` simply doesn't support rewind.
 */
export interface AcpUniverseCapabilities {
  /**
   * The agent implements `universe-editor/rewind_session`. `filesRolledBackByAgent`
   * says whether the agent rolls the working-tree edits back itself (claude:
   * SDK file-checkpointing) or only truncates history and leaves file rollback to
   * the client's change tracker (codex).
   */
  readonly rewind?: {
    readonly filesRolledBackByAgent: boolean
  }
}
