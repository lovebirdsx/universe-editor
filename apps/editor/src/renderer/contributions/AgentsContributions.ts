/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AgentsContributions — Configuration schema, ViewContainer/View, EditorProvider,
 *  and StatusBar wiring for the ACP integration. Grouped into one module to keep
 *  the per-feature footprint small.
 *--------------------------------------------------------------------------------------------*/

import {
  ConfigurationRegistry,
  Disposable,
  IEditorGroupsService,
  IEditorService,
  IInstantiationService,
  ILayoutService,
  IViewsService,
  IWorkbenchContribution,
  PartId,
  ViewContainerLocation,
  ViewContainerRegistry,
  autorun,
  localize,
  type IEditorGroup,
} from '@universe-editor/platform'
import { registerViewWithComponent } from '../services/views/ViewComponentRegistry.js'
import { registerEditorWithComponent } from '../services/editor/EditorComponentRegistry.js'
import { IEditorViewTargetService } from '../services/editor/EditorViewTargetService.js'
import { SessionListPanel } from '../workbench/agents/SessionListPanel.js'
import { SessionsViewToolbar } from '../workbench/agents/SessionsViewToolbar.js'
import { McpServersView, MCP_SERVERS_VIEW_ID } from '../workbench/agents/McpServersView.js'
import { AcpSessionEditor } from '../workbench/agents/AcpSessionEditor.js'
import { McpDebugPanel } from '../workbench/agents/McpDebugPanel.js'
import { AcpSessionEditorInput } from '../services/acp/session/acpSessionEditorInput.js'
import { McpDebugEditorInput } from '../services/acp/mcp/mcpDebugEditorInput.js'
import { findSessionEditor } from '../services/acp/session/revealSessionEditorTab.js'
import { IAcpSessionService } from '../services/acp/session/acpSessionService.js'
import { DEFAULT_COLLAPSE_MODE } from '../services/acp/session/acpCollapseMode.js'
import { AGENT_FONT_SIZE_DEFAULT } from '../services/configuration/fontDefaults.js'

export class AgentsConfigurationContribution extends Disposable implements IWorkbenchContribution {
  constructor() {
    super()
    this._register(
      ConfigurationRegistry.registerConfiguration({
        id: 'acp',
        title: localize('settings.agents', 'Agents'),
        properties: {
          'acp.agents': {
            type: 'array',
            default: [],
            description: localize(
              'settings.acp.agents',
              'Custom ACP-compatible agent commands. Each entry needs `id`, `command`; `args`, `env`, `cwd` are optional. Env values are stored in plain text — keep API keys in real environment variables.',
            ),
          },
          'acp.defaultAgentId': {
            type: 'string',
            default: 'claude-code',
            description: localize(
              'settings.acp.defaultAgentId',
              'Default agent used by "New Agent Session".',
            ),
          },
          'acp.aiFix.agentId': {
            type: 'string',
            default: 'codex',
            description: localize(
              'settings.acp.aiFix.agentId',
              'Agent used by "Fix with AI" (the error-hover quick fix). Each run starts a dedicated session with this agent; invalid ids fall back to the default agent. Configure via the "Configure AI Fix" command.',
            ),
          },
          'acp.aiFix.model': {
            type: 'string',
            default: '',
            description: localize(
              'settings.acp.aiFix.model',
              'Model for "Fix with AI" sessions. Empty follows the agent default. Pick via the "Configure AI Fix" command rather than typing an id.',
            ),
          },
          'acp.aiFix.thoughtLevel': {
            type: 'string',
            default: 'low',
            description: localize(
              'settings.acp.aiFix.thoughtLevel',
              'Thinking depth for "Fix with AI" sessions (e.g. low/medium/high). Empty follows the agent default; values the agent does not offer are ignored with a warning. Pick via the "Configure AI Fix" command.',
            ),
          },
          'acp.aiFix.mode': {
            type: 'string',
            default: '',
            description: localize(
              'settings.acp.aiFix.mode',
              'Mode for "Fix with AI" sessions. Empty does not pin a mode (AI Fix needs write access to fix files, so no mode is pinned by default).',
            ),
          },
          'acp.sideTask.models': {
            type: 'object',
            default: {},
            additionalProperties: { type: 'string' },
            description: localize(
              'settings.acp.sideTask.models',
              'Model a newly created side task starts on, keyed by agent ID (e.g. { "claude-code": "haiku", "codex": "gpt-5-codex-mini" }). A side task inherits its parent session\'s agent, so the entry that applies is the parent\'s agent. The value is one of that agent\'s model option values — not an editor AI-settings model ID — so pick it via the "Configure Side Task Model" command. An agent with no entry, or a value the agent does not offer, inherits the parent session\'s model.',
            ),
          },
          'acp.prefetchBinaries': {
            type: 'boolean',
            default: true,
            description: localize(
              'settings.acp.prefetchBinaries',
              'Download the latest Claude / codex-acp binaries in the background while the editor is idle (managed download only), so upgrading is instant. In a remote workspace the download happens on that host instead of locally. Disable to save bandwidth.',
            ),
          },
          'acp.allowManualBinaryVersion': {
            type: 'boolean',
            default: false,
            description: localize(
              'settings.acp.allowManualBinaryVersion',
              'Allow choosing a Claude / codex-acp binary version other than the one this editor build is pinned to. Off by default: the managed binary always follows the pinned version, so a version picked by hand can never outlive an editor update. Turn it on to switch between the pinned and the latest version in the agent settings "Binary" section — a version other than the pinned one is not verified against this build and may fail to start or behave unexpectedly.',
            ),
          },
          'acp.autoUpgradeBinaries': {
            type: 'boolean',
            default: true,
            description: localize(
              'settings.acp.autoUpgradeBinaries',
              'When an editor update changes the Claude / codex-acp version the built-in agents are pinned to, switch the managed binary to the new pinned version once, in the background (only if a managed binary is already in use). Only consulted while `acp.allowManualBinaryVersion` is on — with manual selection locked (the default) the binary always follows the pinned version anyway. Nothing is downloaded for agents whose binary was never downloaded. A version you picked by hand is kept until the pinned version changes again — except on the first run after this update, which aligns once because no alignment is recorded yet. In a remote workspace the switch happens on that host. Disable to stay on the currently installed version regardless of editor updates.',
            ),
          },
          'acp.claude.source': {
            type: 'string',
            enum: ['download', 'system', 'custom'],
            default: 'download',
            description: localize(
              'settings.acp.claude.source',
              'How to obtain the native Claude binary for the built-in agent: "download" fetches it on first use into the user data folder, "system" reuses a `claude` install found on PATH, "custom" uses the path in `acp.claude.executablePath`.',
            ),
          },
          'acp.claude.executablePath': {
            type: 'string',
            default: '',
            description: localize(
              'settings.acp.claude.executablePath',
              'Absolute path to a Claude executable. Used only when `acp.claude.source` is "custom".',
            ),
          },
          'acp.codex.source': {
            type: 'string',
            enum: ['download', 'system', 'custom'],
            default: 'download',
            description: localize(
              'settings.acp.codex.source',
              'How to obtain the codex-acp adapter binary for the built-in Codex agent: "download" fetches it on first use into the user data folder, "system" reuses a `codex-acp` install found on PATH, "custom" uses the path in `acp.codex.executablePath`.',
            ),
          },
          'acp.codex.executablePath': {
            type: 'string',
            default: '',
            description: localize(
              'settings.acp.codex.executablePath',
              'Absolute path to a codex-acp executable. Used only when `acp.codex.source` is "custom".',
            ),
          },
          'acp.codex.apiKey': {
            type: 'string',
            default: '',
            description: localize(
              'settings.acp.codex.apiKey',
              'OpenAI API key passed to Codex as OPENAI_API_KEY. Stored in plain text — prefer setting a real OPENAI_API_KEY / CODEX_API_KEY environment variable, which the agent inherits automatically when this is left empty.',
            ),
          },
          'acp.permissions.autoApprove': {
            type: 'array',
            default: [],
            description: localize(
              'settings.acp.permissions',
              'Tool-call kinds that are auto-approved without prompting (e.g. "fs.read").',
            ),
          },
          'agentSettings.claude.planPermissionPolicy': {
            type: 'string',
            enum: ['skip', 'auto', 'manual'],
            default: 'skip',
            enumItemLabels: {
              skip: localize('settings.agentSettings.claude.planPermissionPolicy.skip', 'Skip'),
              auto: localize('settings.agentSettings.claude.planPermissionPolicy.auto', 'Auto'),
              manual: localize(
                'settings.agentSettings.claude.planPermissionPolicy.manual',
                'Manual',
              ),
            },
            description: localize(
              'settings.agentSettings.claude.planPermissionPolicy',
              'How the editor answers permission requests from a Claude session while it is in plan mode. "Skip" (default) answers with the one-shot "Yes" option the agent offers — the request goes through once and no rule is written — and switches the CLI\'s own plan-auto classifier off, so every request reaches the editor. "Auto" switches that classifier on and lets it decide; the editor approves nothing on its own. "Manual" switches the classifier off and shows every request as a permission card. This is a personal setting: it is read from user settings only, a workspace or project value is ignored, and changing it applies to sessions created or resumed afterwards. It applies to the Claude agent only, never to the plan-review card (governed by "acp.plan.autoExecute"), and never bypasses an organization\'s managed policy.',
            ),
          },
          'acp.plan.autoExecute': {
            type: 'string',
            enum: ['off', 'bypassPermissions', 'auto', 'acceptEdits', 'default'],
            default: 'off',
            enumItemLabels: {
              off: localize('settings.acp.plan.autoExecute.off', 'Off'),
              bypassPermissions: localize(
                'settings.acp.plan.autoExecute.bypassPermissions',
                'Bypass permissions',
              ),
              auto: localize('settings.acp.plan.autoExecute.auto', 'Auto'),
              acceptEdits: localize('settings.acp.plan.autoExecute.acceptEdits', 'Accept edits'),
              default: localize('settings.acp.plan.autoExecute.default', 'Manually approve edits'),
            },
            description: localize(
              'settings.acp.plan.autoExecute',
              'When a plan-mode session finishes its plan ("Ready to code?"), automatically continue in the selected mode after a short countdown shown on the confirmation card — hover or interact with the card to take over instead. "off" always waits for a manual choice. The plan review card also offers a checkbox that toggles this setting to "bypassPermissions". Codex sessions have no tiers: any value other than "off" implements the plan, and Codex\'s own access mode is left untouched.',
            ),
          },
          'acp.startupTimeoutMs': {
            type: 'number',
            description: localize(
              'settings.acp.startupTimeoutMs',
              'How long to wait (milliseconds) for an agent to answer `initialize` + `session/new` before giving up. Lower this only if you trust your agent to start quickly.',
            ),
          },
          'acp.turnStallTimeoutMs': {
            type: 'number',
            default: 600000,
            description: localize(
              'settings.acp.turnStallTimeoutMs',
              'A running turn that produces no output for this long (milliseconds) is declared wedged: the agent process is killed and the session hot-reconnects, resuming the interrupted turn. Set 0 to disable the watchdog. Sessions waiting for you to answer a question or approve a permission are exempt.',
            ),
          },
          'acp.idleProcessTimeoutMs': {
            type: 'number',
            default: 300000,
            description: localize(
              'settings.acp.idleProcessTimeoutMs',
              'When every session sharing one agent process has been idle for this long (milliseconds), the process is stopped to release memory; it re-handshakes and resumes automatically the next time you send a message. Set 0 to disable.',
            ),
          },
          'acp.mcpServers': {
            type: 'object',
            default: {},
            description: localize(
              'settings.acp.mcpServers',
              'MCP servers forwarded to the agent on session/new, keyed by server name. stdio: `{ "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."], "env": {} } }`. http/sse: `{ "docs": { "type": "http", "url": "https://…", "headers": {} } }`. A `.mcp.json` in the workspace root overrides same-named entries for that project. The default on/off switch is not part of these entries — it is kept per user/workspace in the MCP settings panel or the session picker. Transports the agent does not support (http/sse) are skipped with a warning; env/header values are stored in plain text — keep secrets in real environment variables.',
            ),
          },
          'acp.deepLink.allowAutoSubmit': {
            type: 'boolean',
            default: true,
            description: localize(
              'settings.acp.deepLink.allowAutoSubmit',
              'Allow `universe-editor://agent/new?prompt=…` deep links to send the prompt automatically. Enabled by default; disable to have links only fill the input box so you review before sending. A link can force fill-only with `autoSubmit=false`.',
            ),
          },
          'acp.notifications.enabled': {
            type: 'boolean',
            default: true,
            description: localize(
              'settings.acp.notifications.enabled',
              'Show an OS desktop notification when an agent needs attention (permission request, question, task completed, or error) while the editor window is not focused. Clicking the notification focuses the window and jumps to that session. Plan-review cards that auto-continue on their own (see `acp.plan.autoExecute`) do not notify.',
            ),
          },
          'acp.defaultCollapseModes': {
            type: 'object',
            default: {
              'claude-code': DEFAULT_COLLAPSE_MODE,
              codex: DEFAULT_COLLAPSE_MODE,
            },
            description: localize(
              'settings.acp.defaultCollapseModes',
              'Default timeline display mode for new sessions per agent ID. "onlyMessage" is the default, and agents not listed here fall back to it as well. Possible values: "default" (smart per-kind folding), "collapsed" (all folded), "expanded" (all unfolded, except that at most one sub-agent card stays open), "hideThinking" (hide thought cards, smart folding otherwise), "onlyMessage" (keep every user and agent message, including inside sub-agent cards; thinking and ordinary tool cards hidden, sub-agent cards, key status cards and user-input cards always kept). Example: { "claude-code": "default", "codex": "collapsed" }.',
            ),
          },
          'acp.rememberCollapseMode': {
            type: 'boolean',
            default: false,
            description: localize(
              'settings.acp.rememberCollapseMode',
              'Remember the timeline display mode: when on, changing the display mode in any session updates `acp.defaultCollapseModes` for that agent, so new sessions start in the last mode you picked.',
            ),
          },
          'acp.timeline.followSelectionOnScroll': {
            type: 'boolean',
            default: false,
            description: localize(
              'settings.acp.timeline.followSelectionOnScroll',
              'Update the selected timeline card to follow the top visible card while manually scrolling. Clicking, keyboard navigation and outline jumps lock the selection until the next manual scroll; programmatic scrolls such as streaming auto-follow never move it.',
            ),
          },
          'acp.mcpCard.defaultExpanded': {
            type: 'string',
            enum: ['both', 'output', 'none'],
            default: 'both',
            description: localize(
              'settings.acp.mcpCard.defaultExpanded',
              'Which sections of an MCP tool-call card start expanded: "both" (input and output), "output" (output only), or "none" (all collapsed).',
            ),
          },
          'acp.fontSize': {
            type: 'number',
            default: AGENT_FONT_SIZE_DEFAULT,
            minimum: 8,
            maximum: 24,
            description: localize(
              'settings.acp.fontSize',
              'Controls the base font size (in pixels) of the Agent chat panel. Code blocks and other content scale relative to this.',
            ),
          },
          'acp.fontFamily': {
            type: 'string',
            default: '',
            description: localize(
              'settings.acp.fontFamily',
              'Controls the font family of the Agent chat panel. Leave empty to inherit the workbench UI font.',
            ),
          },
          'acp.subscriptionUsage.refreshIntervalMs': {
            type: 'number',
            default: 60000,
            minimum: 15000,
            description: localize(
              'settings.acp.subscriptionUsage.refreshIntervalMs',
              'How often (milliseconds) the official-subscription usage indicator (Claude plan windows / Codex rate limits) refreshes. Each refresh reaches the running agent process, so this polls far less often than the gateway usage indicator.',
            ),
          },
          'acp.subscriptionUsage.staleAfterMs': {
            type: 'number',
            default: 600000,
            minimum: 60000,
            description: localize(
              'settings.acp.subscriptionUsage.staleAfterMs',
              'How long (milliseconds) a subscription usage reading stays trustworthy. Past this the indicator dims the number and its tooltip shows when the data was read.',
            ),
          },
          'acp.sessions.confirmDelete': {
            type: 'boolean',
            default: true,
            description: localize(
              'settings.acp.sessions.confirmDelete',
              'Ask for confirmation before deleting a session.',
            ),
          },
          'acp.sessions.historyScope': {
            type: 'string',
            default: 'workspace',
            enum: ['workspace', 'worktree', 'all'],
            enumItemLabels: {
              workspace: localize(
                'settings.acp.sessions.historyScope.workspace',
                'Current Workspace',
              ),
              worktree: localize('settings.acp.sessions.historyScope.worktree', 'Current Worktree'),
              all: localize('settings.acp.sessions.historyScope.all', 'All'),
            },
            description: localize(
              'settings.acp.sessions.historyScope.description',
              'Controls which sessions are listed in the agent session history. "Current Worktree" includes sessions from sibling git worktrees of the same repository; "All" lists sessions across every project.',
            ),
          },
          'acp.prompt.confirmShortFirstMessageLength': {
            type: 'number',
            default: 20,
            minimum: 0,
            description: localize(
              'settings.acp.prompt.confirmShortFirstMessageLength',
              'Minimum character length for the first message in a session. If the message is shorter, a confirmation dialog is shown before sending. Set to 0 to disable.',
            ),
          },
          'acp.prompt.historyMaxEntries': {
            type: 'number',
            default: 50,
            minimum: 1,
            maximum: 500,
            description: localize(
              'settings.acp.prompt.historyMaxEntries',
              'Maximum number of prompt history entries stored globally (shared across all workspaces). Older entries are dropped when the limit is reached.',
            ),
          },
          'acp.prompt.image.maxSizeMB': {
            type: 'number',
            default: 5,
            minimum: 1,
            maximum: 50,
            description: localize(
              'settings.acp.prompt.image.maxSizeMB',
              'Maximum size in megabytes for a single image attached to a prompt, measured after automatic compression. Originals over 50 MB are rejected; GIFs are not compressed and count at their original size.',
            ),
          },
          'acp.prompt.image.maxCount': {
            type: 'number',
            default: 20,
            minimum: 1,
            maximum: 50,
            description: localize(
              'settings.acp.prompt.image.maxCount',
              'Maximum number of images that can be attached to a single prompt.',
            ),
          },
          'acp.prompt.richMarkdown.enabled': {
            type: 'boolean',
            default: false,
            description: localize(
              'settings.acp.prompt.richMarkdown.enabled',
              'Render Markdown in the Agent prompt input and in sent user messages. Off by default: the existing plain-text prompt editor is used when disabled.',
            ),
          },
          'acp.projectRoots': {
            type: 'array',
            default: [],
            items: { type: 'string' },
            description: localize(
              'settings.acp.projectRoots',
              'Permanent list of sub-project directories. Accepts absolute paths or paths relative to the workspace root.',
            ),
          },
          'acp.subProject.detectEnabled': {
            type: 'boolean',
            default: true,
            description: localize(
              'settings.acp.subProject.detectEnabled',
              'Detect the project root of the active file automatically when creating a new session.',
            ),
          },
          'acp.subProject.detectMarkers': {
            type: 'array',
            default: [
              '.git',
              'package.json',
              'tsconfig.json',
              'p4config',
              'p4config.txt',
              '.p4ignore',
              'Cargo.toml',
              'go.mod',
              'CMakeLists.txt',
              'pyproject.toml',
            ],
            items: { type: 'string' },
            description: localize(
              'settings.acp.subProject.detectMarkers',
              'Marker files used to identify a sub-project.',
            ),
          },
          'acp.subProject.maxDepth': {
            type: 'number',
            default: 20,
            minimum: 1,
            maximum: 100,
            description: localize(
              'settings.acp.subProject.maxDepth',
              'Maximum directory depth to walk upward when looking for a sub-project marker.',
            ),
          },
        },
      }),
    )
  }
}

export class SessionsViewContainerContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor() {
    super()

    this._register(
      ViewContainerRegistry.registerViewContainer({
        id: 'workbench.view.sessions',
        label: localize('viewContainer.sessions', 'Sessions'),
        icon: 'comment-discussion',
        order: 2,
        location: ViewContainerLocation.SecondarySideBar,
      }),
    )

    this._register(
      registerViewWithComponent(
        {
          id: 'workbench.view.sessions.main',
          name: localize('view.sessions.main', 'Sessions'),
          containerId: 'workbench.view.sessions',
          icon: 'comment-discussion',
          order: 1,
        },
        SessionListPanel,
        SessionsViewToolbar,
      ),
    )

    this._register(
      registerViewWithComponent(
        {
          id: MCP_SERVERS_VIEW_ID,
          name: localize('view.sessions.mcp', 'MCP Servers'),
          containerId: 'workbench.view.sessions',
          order: 2,
        },
        McpServersView,
      ),
    )
  }
}

export class AgentsEditorProviderContribution extends Disposable implements IWorkbenchContribution {
  constructor() {
    super()
    this._register(
      registerEditorWithComponent(
        {
          typeId: AcpSessionEditorInput.TYPE_ID,
          componentKey: 'agents.session',
          deserialize: (data, accessor) =>
            typeof data === 'string' ? AcpSessionEditorInput.deserialize(data, accessor) : null,
        },
        AcpSessionEditor,
      ),
    )
    // No deserialize: the debugger tab is deliberately not restored across a
    // window reload — see McpDebugEditorInput.
    this._register(
      registerEditorWithComponent({ typeId: McpDebugEditorInput.TYPE_ID }, McpDebugPanel),
    )
  }
}

/**
 * Lazy-restores the previously-active ACP session AND kicks off the
 * cross-agent `session/list` hydrate when the Sessions view first becomes
 * visible after an editor restart (or after a workspace swap). Both calls
 * are idempotent on the service side — the contribution only owns the
 * visibility trigger so we never spawn agent subprocesses inside the
 * workspace cwd until the user actually looks at the Sessions UI.
 */
export class AgentsSessionRestoreContribution extends Disposable implements IWorkbenchContribution {
  constructor(
    @ILayoutService layout: ILayoutService,
    @IViewsService views: IViewsService,
    @IAcpSessionService sessions: IAcpSessionService,
  ) {
    super()
    this._register(
      autorun((r) => {
        if (!layout.visible.read(r)[PartId.SecondarySideBar]) return
        const active =
          views.activeContainerByLocation.read(r)[ViewContainerLocation.SecondarySideBar]
        if (active !== 'workbench.view.sessions') return
        sessions.requestHydrateIfNeeded()
        void sessions.tryRestoreActiveSession()
      }),
    )
  }
}

/**
 * Stops the live agent subprocess whenever the user closes an
 * AcpSessionEditorInput tab. A non-empty session's history entry is preserved
 * so a later click in the session list can re-resume it; an empty session
 * (never messaged) has no agent-side transcript to resume, so `closeSession`
 * drops its row too.
 *
 * One close path is filtered out so we don't kill a session the user still cares
 * about: the same `AcpSessionEditorInput` still open in another group (split
 * view) — treat that as "still showing" and skip.
 */
export class AgentsSessionEditorLifecycleContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor(
    @IEditorGroupsService private readonly _editorGroups: IEditorGroupsService,
    @IAcpSessionService private readonly _sessions: IAcpSessionService,
  ) {
    super()
    for (const group of this._editorGroups.groups) {
      this._subscribeGroup(group)
    }
    this._register(this._editorGroups.onDidAddGroup((group) => this._subscribeGroup(group)))
    this._register(
      this._sessions.onDidCloseSession((closedId) => {
        for (const group of this._editorGroups.groups) {
          for (const editor of [...group.editors]) {
            if (editor instanceof AcpSessionEditorInput && editor.sessionId === closedId) {
              group.closeEditor(editor)
            }
          }
        }
      }),
    )
  }

  private _subscribeGroup(group: IEditorGroup): void {
    this._register(
      group.onDidChangeModel((e) => {
        if (e.kind !== 'close') return
        const closed = e.editor
        if (!(closed instanceof AcpSessionEditorInput)) return
        // `moveEditor` 实现为 detach(触发 'close')→ open,二者同步。detach 触发的
        // 'close' 与真正关闭无法区分,且发生在 editor 进入目标组之前。把判断推到
        // 微任务,等同步的 detach+open 结束后再看 editor 是否还在某个组——拖动分屏
        // 时它已落在目标组,stillOpen 为 true → 不误杀 session。
        queueMicrotask(() => {
          const stillOpen = this._editorGroups.groups.some((g) =>
            g.editors.some((ed) => ed instanceof AcpSessionEditorInput && ed.id === closed.id),
          )
          if (stillOpen) return
          const session = this._sessions.getById(closed.sessionId)
          if (!session) return
          void this._sessions.closeSession(session.id)
        })
      }),
    )
  }
}

/**
 * Keeps `IAcpSessionService.activeSession` and the session editor in the view
 * target (the last-used editor surface, so an auxiliary window's session stays
 * active while the user works in the main window) in sync, in both directions.
 * Multiple session editors can be open at once; whichever session editor the
 * user last interacted with should become the active session so session-scoped
 * UI (the Session Changes view, the status-bar MCP summary, …) tracks it.
 * Without this, `activeSession` only moves on explicit list/new actions and
 * stale-looks when the user clicks between session tabs. Conversely, when
 * something else moves `activeSession` (session list click, new/resumed
 * session, deep link), its chat must come to the front as a tab.
 *
 * The forward direction opens a tab in the ACTIVE group only when the session
 * is not already showing in some other group — `openEditor`'s dedup is scoped
 * to the active group, so opening in that case would duplicate the tab instead
 * of revealing it. That guard is deliberately the opposite of the one
 * `revealSessionEditorTab` uses (see its header): there a session already in
 * the active group must still go through `openEditor` so a user-driven session
 * swap re-activates the tab in place.
 */
export class AgentsActiveSessionSyncContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor(
    @IEditorService private readonly _editor: IEditorService,
    @IEditorViewTargetService private readonly _viewTarget: IEditorViewTargetService,
    @IEditorGroupsService private readonly _editorGroups: IEditorGroupsService,
    @IInstantiationService private readonly _inst: IInstantiationService,
    @IAcpSessionService private readonly _sessions: IAcpSessionService,
  ) {
    super()
    this._register(
      autorun((r) => {
        const active = this._viewTarget.targetEditor.read(r)
        if (!(active instanceof AcpSessionEditorInput)) return
        if (this._sessions.activeSessionId.get() === active.sessionId) return
        // Only retarget to a live session; a not-yet-resumed editor leaves the
        // pointer alone until AcpSessionResumer brings it up (which itself calls
        // setActive on success).
        if (this._sessions.getById(active.sessionId)) this._sessions.setActive(active.sessionId)
      }),
    )
    this._register(
      autorun((r) => {
        // Read unconditionally: an autorun only tracks the observables it
        // actually reads on that run, so bailing before this line would drop
        // the subscription and later swaps would silently no-op.
        const active = this._sessions.activeSession.read(r)
        if (!active) return
        if (this._isSessionOpenInInactiveGroup(active.id)) return
        this._editor.openEditor(
          this._inst.createInstance(AcpSessionEditorInput, active.id, active.agentId, undefined),
        )
      }),
    )
  }

  private _isSessionOpenInInactiveGroup(sessionId: string): boolean {
    const found = findSessionEditor(this._editorGroups, sessionId)
    return found !== undefined && found.group !== this._editorGroups.openTargetGroup
  }
}
