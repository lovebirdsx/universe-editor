/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Dependency-count guard for AcpSessionService (roadmap 06 · task 1).
 *
 *  The facade regressed once before (14 → 16 injects) while everything else
 *  shrank — the one metric that went the wrong way. This test freezes the
 *  constructor's injected-dependency count so any *increase* fails CI and must
 *  be argued for in review (bump the number here, next to a comment saying why
 *  the new dependency can't live on the registry / coordinator instead).
 *
 *  The target is ≤ 12: as responsibilities move out (title orchestration, auth
 *  cooldown, MCP-dropped alerts), ratchet MAX_INJECTED down toward it. Never up
 *  without a written justification.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { _util } from '@universe-editor/platform'
import { AcpSessionService } from '../acpSessionService.js'

// Current: 21 injected services (was 17; auth-guidance + session-construction
// responsibilities moved to IAcpAuthGuidanceService / IAcpSessionFactory).
// Ratchet DOWN as responsibilities move out (roadmap 06 · task 1 target ≤ 12).
// Raising this requires a review note here explaining why the dependency can't
// be reached via _registry / _coordinator / a collaborator service.
//
// +1 IFileService (session-scoped MCP selection): resolving the wire MCP list
// reads the project-level `.mcp.json` from the workspace root — that file
// lives on the workspace filesystem, not in configuration, so no existing
// collaborator (config / registry / coordinator) can reach it.
//
// +1 IExtensionMcpServersService (declarative `contributes.mcpServers`):
// extension-contributed MCP servers are a RUNTIME source — they are never
// written to any settings layer, so IConfigurationService cannot surface them,
// and no other collaborator owns the scanned-extension record. The facade
// needs the record (merge layer) + whenReady (cold-start barrier) +
// onDidChange (pool refresh).
//
// +1 IMcpServerEnablementService (storage-backed MCP default on/off): the
// default enable switch moved out of `acp.mcpServers` entries into
// IStorageService (GLOBAL + WORKSPACE scopes). It is a distinct storage domain
// with its own cold-start barrier and change event — no existing collaborator
// (config reads settings layers, extension service owns the manifest record)
// can answer isEnabled/whenReady/onDidChange for it. The facade needs all
// three to annotate the definition pool and keep it fresh; writes go straight
// to IMcpServerEnablementService from the UI (no facade method).
// +1 IWindowsService (OOM crash-loop guard): the "skip auto-resume after a
// recent OOM crash" decision needs this window's last render-process-gone
// record, which lives in the main process behind IWindowsService
// (getLastRenderCrash). The facade injects it only to hand the query to the
// restore coordinator's shouldSkipAutoResume callback — the coordinator
// itself is constructed with plain callbacks and stays IPC-free, so the
// dependency cannot move there without leaking the proxy into its tests.
// +1 IEnvironmentSnapshotService (builtin agent skills root): every local
// session request (new/load/resume/fork) seeds `additionalDirectories` with
// the editor's bundled agent-skills directory. That path is a main-process
// runtime fact (app.isPackaged / process.resourcesPath) no renderer-side
// collaborator can derive — config reads settings layers, the registry owns
// agent presets, the coordinator owns restore timing. Memoized single read;
// must be a required injection — an optional (`?`) trailing service parameter
// breaks createInstance's GetLeadingNonServiceArgs overload under tsc.
// +1 IAcpModelCandidateService (gateway model candidates in `_meta.extraModels`):
// the extra model ids join the AI provider registry (IAiModelService) with the
// per-agent credential selection (claude/codex config services) — no existing
// collaborator owns that join, and the three wire paths that must carry the
// ids (session/new + session/load + session/resume) all live on the facade.
// +1 ISubProjectService (sub-root session hydrate on restart): the restore
// coordinator must sweep every configured sub-project root so a chat started
// inside an `acp.projectRoots` subdirectory survives relaunch. getScopes() is
// the single source merging workspace root + config + filesystem detection —
// no existing collaborator (config reads settings layers, the registry owns
// agent presets, the coordinator owns timing) can enumerate that set. The
// facade injects it only to hand getScopes() to the coordinator, mirroring
// IWindowsService above.
// +1 IAgentMcpConfigService (per-agent MCP config import): the agent-owned
// config files (`~/.claude.json`, `~/.claude/settings.json`,
// `~/.codex/config.toml`, `<cwd>/.codex/config.toml`) are read-only external
// sources keyed by agent affinity — they live outside every settings layer,
// so IConfigurationService cannot surface them, and no other collaborator
// owns the claude/codex config channels. The facade needs the routed layers
// (merge input) + onDidChange (pool refresh); per-agent filtering happens in
// `_mcpLayers` via the service's `readAgentMcpLayers`.
// +1 IAcpLastSessionCwdService (default cwd for new sessions): the remembered
// directory is a PersistedStateBase storage domain of its own (workspace-first
// + global fallback, stale-directory background probe) — no existing
// collaborator (history owns per-session entries, agentDefaults owns
// configOption values) holds a single last-wins cwd, and the facade's
// synchronous `createSession` default-cwd gate must read it without IO.
// +1 IAcpCodexAutoReviewGuard (codex Auto review × custom provider): a sibling
// of IAcpAuthGuidanceService — per-session advisory notifications, wired at the
// same two construction points (create + resume). Its state is a credential
// reverse lookup (ICodexConfigService.resolveActiveAuth per authority) plus a
// per-session configOptions subscription; nothing on AcpSessionRegistry /
// AcpSessionRestoreCoordinator owns either, and wiring it from a contribution
// over `sessions` would fork the per-session wiring path that auth-guidance,
// recovery, config-options-cache and MCP drift all share on the facade.
// +1 IClaudeConfigService (per-session auth env pin): the three credential keys
// a Claude session starts under land in `_meta.claudeCode.options.settings.env`
// so a provider switch cannot reset the session's live CLI. The values are
// literal settings.json contents — `resolveActiveAuth` only names the
// credential, it cannot return it — and the snapshot is per-session state
// owned by the same four handshake paths that already carry the plan-policy
// pin, so no existing collaborator can hold it.
// +1 ICodexConfigService (codex project local layer injection): each codex
// handshake forwards `<cwd>/.codex/config.local.toml` via `_meta.codex.localConfig`.
// The scoped layer is a host-side file keyed by cwd + authority; no existing
// collaborator (MCP config only imports MCP tables, the auth guard reads status)
// can return its config payload, and the same four handshake paths live here.
// +1 IWorkspaceTrustManagementService (workspace trust gate for that codex
// local-config injection): the untrusted-folder guard must read the trusted
// state, which only the trust service owns.
const MAX_INJECTED = 28

describe('AcpSessionService dependency budget', () => {
  it('does not exceed the injected-dependency ceiling', () => {
    const deps = _util.getServiceDependencies(AcpSessionService)
    expect(deps.length).toBeLessThanOrEqual(MAX_INJECTED)
  })
})
