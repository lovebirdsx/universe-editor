/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  AfterRestore-phase contribution registrations. Importing this module (side
 *  effect) registers every AfterRestore contribution with `ContributionsRegistry`.
 *--------------------------------------------------------------------------------------------*/

import { ContributionsRegistry, WorkbenchPhase } from '@universe-editor/platform'
import { AbnormalExitNotificationContribution } from '../AbnormalExitNotificationContribution.js'
import { HeapSnapshotNotificationContribution } from '../HeapSnapshotNotificationContribution.js'
import { BugRecordingContribution } from '../bugRecordingContribution.js'
import { BugRecordingOrphanContribution } from '../BugRecordingOrphanContribution.js'
import { JsonSchemaContextContribution } from '../JsonSchemaContextContribution.js'
import { JsonLanguageFeaturesContribution } from '../JsonLanguageFeaturesContribution.js'
import { MarkdownInlineCodeSymbolContribution } from '../MarkdownInlineCodeSymbolContribution.js'
import { MarkdownInlineCodeCommitContribution } from '../MarkdownInlineCodeCommitContribution.js'
import { InlineCompletionContribution } from '../InlineCompletionContribution.js'
import { AiFixCodeActionContribution } from '../AiFixCodeActionContribution.js'
import { AiStatusBarContribution } from '../AiStatusBarContribution.js'
import { FileEditorStatusContribution } from '../FileEditorStatusContribution.js'
import { FocusScopeStatusContribution } from '../FocusScopeStatusContribution.js'
import { ScmBlameContribution } from '../ScmBlameContribution.js'
import { ScmSelectedRepoContribution } from '../ScmSelectedRepoContribution.js'
import { CommitChangesViewResetContribution } from '../CommitChangesViewResetContribution.js'
import { GitGraphViewResetContribution } from '../GitGraphViewResetContribution.js'
import { MergeConflictContribution } from '../MergeConflictContribution.js'
import { MemoryPressureContribution } from '../MemoryPressureContribution.js'
import { MemoryReminderContribution } from '../MemoryReminderContribution.js'
import { DirtyDiffContribution } from '../DirtyDiffContribution.js'
import { ExternalChangeWatcher } from '../ExternalChangeWatcher.js'
import { SearchResultsFileWatchContribution } from '../SearchResultsFileWatchContribution.js'
import { GlobalDragAndDropContribution } from '../GlobalDragAndDropContribution.js'
import { WorkspaceRecentMenuContribution } from '../WorkspaceRecentMenuContribution.js'
import { WorkspaceFocusRestoreContribution } from '../WorkspaceFocusRestoreContribution.js'
import { ViewFocusMemoryContribution } from '../ViewFocusMemoryContribution.js'
import { FocusPulseContribution } from '../FocusPulseContribution.js'
import { WorkspaceExplorerRevealContribution } from '../WorkspaceExplorerRevealContribution.js'
import { WindowTitleContribution } from '../WindowTitleContribution.js'
import { ExplorerAutoRevealContribution } from '../ExplorerAutoRevealContribution.js'
import { ExplorerFocusRefreshContribution } from '../ExplorerFocusRefreshContribution.js'
import { RecentFilesContribution } from '../RecentFilesContribution.js'
import { NotificationStatusContribution } from '../NotificationStatusContribution.js'
import { WorkspaceTrustContribution } from '../WorkspaceTrustContribution.js'
import { ExtensionDevelopmentContribution } from '../ExtensionDevelopmentContribution.js'
import { ExtensionDevelopmentAutoReloadContribution } from '../ExtensionDevelopmentAutoReloadContribution.js'
import { ExtensionsUpdateContribution } from '../ExtensionsUpdateContribution.js'
import { UpdateContribution } from '../UpdateContribution.js'
import { ReleaseNotesContribution } from '../ReleaseNotesContribution.js'
import { LogTailContribution } from '../LogTailContribution.js'
import { ErrorLogAutoRevealContribution } from '../ErrorLogAutoRevealContribution.js'
import {
  AgentsActiveSessionSyncContribution,
  AgentsSessionEditorLifecycleContribution,
  AgentsSessionRestoreContribution,
} from '../AgentsContributions.js'
import { AgentNotificationContribution } from '../AgentNotificationContribution.js'
import { SessionStatusCountsContribution } from '../SessionStatusCountsContribution.js'
import { SwarmReviewNotificationContribution } from '../SwarmReviewNotificationContribution.js'
import { TriggerRunNotificationContribution } from '../TriggerRunNotificationContribution.js'
import { TriggerManagerStatusContribution } from '../TriggerManagerStatusContribution.js'
import { FirstRunAgentOnboardingContribution } from '../FirstRunAgentOnboardingContribution.js'
import { SessionShutdownParticipant } from '../SessionShutdownParticipant.js'
import { TrustedViewShutdownParticipant } from '../TrustedViewShutdownParticipant.js'
import { StartupPerformanceStatusContribution } from '../StartupPerformanceStatusContribution.js'
import { TerminalEditorLifecycleContribution } from '../TerminalEditorLifecycleContribution.js'
import { MonacoKeybindingSyncContribution } from '../MonacoKeybindingSyncContribution.js'
import { MonacoDefaultKeybindingOverrideContribution } from '../MonacoDefaultKeybindingOverrideContribution.js'
import { DocumentSyncContribution } from '../DocumentSyncContribution.js'
import { AutoSaveContribution } from '../AutoSaveContribution.js'
import { WillSaveParticipantContribution } from '../WillSaveParticipantContribution.js'
import { CodeActionsOnSaveContribution } from '../CodeActionsOnSaveContribution.js'
import { DidSaveNotificationContribution } from '../DidSaveNotificationContribution.js'
import { MarkdownPasteContribution } from '../MarkdownPasteContribution.js'
import { MarkdownDropContribution } from '../MarkdownDropContribution.js'
import { MarkdownUpdateLinksOnRenameContribution } from '../MarkdownUpdateLinksOnRenameContribution.js'
import { RetargetEditorsOnRenameContribution } from '../RetargetEditorsOnRenameContribution.js'
import { EditorOpenerContribution } from '../EditorOpenerContribution.js'
import { PeekNavigationContribution } from '../PeekNavigationContribution.js'
import {
  DirtyEditorsActivityContribution,
  ScmActivityContribution,
  SwarmActivityContribution,
} from '../ActivityBarBadgeContributions.js'
import { ActiveRepoSyncContribution } from '../ActiveRepoSyncContribution.js'
import { OutlineViewStateContribution } from '../OutlineViewStateContribution.js'
import { TimelineViewStateContribution } from '../TimelineViewStateContribution.js'
import { HistoryContribution } from '../HistoryContribution.js'
import { StartupFileContribution } from '../StartupFileContribution.js'
import { DeepLinkContribution } from '../DeepLinkContribution.js'
import { StartupSessionContribution } from '../StartupSessionContribution.js'
import { SessionChangesDiffSyncContribution } from '../SessionChangesDiffSyncContribution.js'
import { SessionWatchedChangesContribution } from '../SessionWatchedChangesContribution.js'
import { DiffLiveContentSyncContribution } from '../DiffLiveContentSyncContribution.js'
import { LargeFileOptimizationsContribution } from '../LargeFileOptimizationsContribution.js'
import { TabSwitchPerfContribution } from '../TabSwitchPerfContribution.js'
import { InteractionPerfContribution } from '../InteractionPerfContribution.js'
import { TextMateContribution } from '../TextMateContribution.js'
import { ModelLanguageResyncContribution } from '../ModelLanguageResyncContribution.js'
import { RemoteStatusContribution } from '../RemoteStatusContribution.js'
import { RemoteReconnectionUxContribution } from '../RemoteReconnectionUxContribution.js'

// `activeEditorHasJsonSchema` context key — drives the editor-title "Show JSON
// Schema" action. AfterRestore: the editor service + schema registry are live,
// and it only gates an editor-title affordance (not first-paint).
ContributionsRegistry.registerContribution(
  'workbench.contrib.jsonSchemaContext',
  JsonSchemaContextContribution,
  WorkbenchPhase.AfterRestore,
)

// Abnormal-exit notification: the report is consume-once on the main side, so
// the first window to reach AfterRestore surfaces it; later windows get null.
ContributionsRegistry.registerContribution(
  'workbench.contrib.abnormalExitNotification',
  AbnormalExitNotificationContribution,
  WorkbenchPhase.AfterRestore,
)

// Heap-snapshot round reports (started / captured / skipped / failed / stopped). The
// round itself lives in main and is started by an explicit command; this only listens,
// and only to the reports main addressed to this window. AfterRestore so the
// notification service is live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.heapSnapshotNotification',
  HeapSnapshotNotificationContribution,
  WorkbenchPhase.AfterRestore,
)

// Bug recording hooks + status bar. AfterRestore so the status bar and the
// editor/notification/ACP observables the hooks read are all live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.bugRecording',
  BugRecordingContribution,
  WorkbenchPhase.AfterRestore,
)

// Orphan recording prompt: consume-once on the main side, same as the
// abnormal-exit report above.
ContributionsRegistry.registerContribution(
  'workbench.contrib.bugRecordingOrphan',
  BugRecordingOrphanContribution,
  WorkbenchPhase.AfterRestore,
)

// JSON document symbols (Outline / breadcrumbs / Go to Symbol in File) via a
// provider that delegates to Monaco's built-in JSON worker. AfterRestore so the
// language features service + Monaco are live, mirroring the other language
// feature wiring.
ContributionsRegistry.registerContribution(
  'workbench.contrib.jsonLanguageFeatures',
  JsonLanguageFeaturesContribution,
  WorkbenchPhase.AfterRestore,
)

// Markdown inline-code symbols: F12 / Ctrl+Click on `` `Foo` `` resolves through
// every workspace symbol provider. Same phase as the JSON language feature so
// Monaco and ILanguageFeaturesService are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.markdownInlineCodeSymbols',
  MarkdownInlineCodeSymbolContribution,
  WorkbenchPhase.AfterRestore,
)

ContributionsRegistry.registerContribution(
  'workbench.contrib.markdownInlineCodeCommits',
  MarkdownInlineCodeCommitContribution,
  WorkbenchPhase.AfterRestore,
)

ContributionsRegistry.registerContribution(
  'workbench.contrib.inlineCompletion',
  InlineCompletionContribution,
  WorkbenchPhase.AfterRestore,
)

// Bottom-right status-bar cluster: new session / choose agent / AI quick settings
// (moved out of the title bar). AfterRestore so the status bar is live; the
// component registers before the entry is added to avoid a fallback first paint.
ContributionsRegistry.registerContribution(
  'workbench.contrib.aiStatusBar',
  AiStatusBarContribution,
  WorkbenchPhase.AfterRestore,
)

// "Fix with AI" quickfix on marker hovers (monaco renders the sparkle button
// for an isAI code action). AfterRestore alongside the other language-feature
// wiring; registration itself waits on MonacoLoader.ensureInitialized().
ContributionsRegistry.registerContribution(
  'workbench.contrib.aiFixCodeAction',
  AiFixCodeActionContribution,
  WorkbenchPhase.AfterRestore,
)

// File editor cursor / language / encoding entries — only mount once both the
// status bar and the editor area are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.fileEditorStatus',
  FileEditorStatusContribution,
  WorkbenchPhase.AfterRestore,
)

// Focus-folders status entry: "Focus: N folders" while a focus set is active.
// AfterRestore so the status bar is live; the focus scope service is an eager
// singleton and its state is already resolved by then.
ContributionsRegistry.registerContribution(
  'workbench.contrib.focusScopeStatus',
  FocusScopeStatusContribution,
  WorkbenchPhase.AfterRestore,
)

// Hydrate + persist the SCM view's selected repo at the workbench level (not in
// the view component), so dirty-diff/blame arbitration sees the restored
// selection even when the SCM panel never mounts. Registered before the
// arbitration consumers so the restore is already in flight when they start.
ContributionsRegistry.registerContribution(
  'workbench.contrib.scmSelectedRepo',
  ScmSelectedRepoContribution,
  WorkbenchPhase.AfterRestore,
)

// Clear the Commit Changes view's module-level payload when the workspace root
// changes (switch / close folder), so stale commit content from the previous
// workspace never lingers. AfterRestore alongside the other SCM view state.
ContributionsRegistry.registerContribution(
  'workbench.contrib.commitChangesViewReset',
  CommitChangesViewResetContribution,
  WorkbenchPhase.AfterRestore,
)

// Clear the Git Graph editor's module-level state when the workspace root
// changes (switch / close folder). Without this the previous workspace's repo
// root is re-asserted onto the freshly restarted git extension via
// `git-graph.setRepo`, silently pointing graph mutations (e.g. Reset current
// branch) at the OLD workspace's checkout.
ContributionsRegistry.registerContribution(
  'workbench.contrib.gitGraphViewReset',
  GitGraphViewResetContribution,
  WorkbenchPhase.AfterRestore,
)

// Inline blame on the cursor line + status-bar entry + hover. AfterRestore so
// the editor area, status bar and Monaco are live; blame data is fetched lazily
// from the owning SCM provider's contributed command once it activates.
ContributionsRegistry.registerContribution(
  'workbench.contrib.scmBlame',
  ScmBlameContribution,
  WorkbenchPhase.AfterRestore,
)

// Inline merge-conflict resolution: scans the active file editor for conflict
// markers (git and Perforce formats), tints the regions, and floats Accept
// Current/Incoming/Both + Compare actions on each conflict. AfterRestore so
// the editor area + Monaco are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.mergeConflict',
  MergeConflictContribution,
  WorkbenchPhase.AfterRestore,
)

// VSCode-style dirty diff: gutter bars + overview-ruler marks for lines changed
// vs git HEAD. AfterRestore so the editor area, Monaco and SCM model are live;
// HEAD content is fetched lazily from the `git` extension's contributed command.
ContributionsRegistry.registerContribution(
  'workbench.contrib.dirtyDiff',
  DirtyDiffContribution,
  WorkbenchPhase.AfterRestore,
)

// Renderer heap watermark. AfterRestore rather than Eventually: the point is to have
// been watching the whole time, so the first sample lands before the user can do
// anything expensive.
ContributionsRegistry.registerContribution(
  'workbench.contrib.memoryPressure',
  MemoryPressureContribution,
  WorkbenchPhase.AfterRestore,
)

// The reminder for a heap that stays high while the releasers above demonstrably fail to
// bring it down. AfterRestore for the same reason as the watermark itself (it has to have
// been watching the whole time), and it also consumes the one-shot reload intent the
// "reload and start the diagnosis" command leaves in sessionStorage — which must happen in
// the renderer that came back from that reload.
ContributionsRegistry.registerContribution(
  'workbench.contrib.memoryReminder',
  MemoryReminderContribution,
  WorkbenchPhase.AfterRestore,
)

// External-change watcher — subscribes to the file watcher and reconciles
// open FileEditorInputs with disk on every batch. AfterRestore so any
// previously-open editors are already attached to groups.
ContributionsRegistry.registerContribution(
  'workbench.contrib.externalChangeWatcher',
  ExternalChangeWatcher,
  WorkbenchPhase.AfterRestore,
)

// Keeps the cached Search results honest while the view is unmounted — opening
// Search after deleting a file must not restore matches for it from the session
// cache. AfterRestore for the same reason as the external-change watcher.
ContributionsRegistry.registerContribution(
  'workbench.contrib.searchResultsFileWatch',
  SearchResultsFileWatchContribution,
  WorkbenchPhase.AfterRestore,
)

// Window-level safety net: preventDefault file/resource drags so dropping over
// any unhandled gap never makes Electron navigate to the file. AfterRestore so
// it installs once the workbench UI (and its drop targets) are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.globalDragAndDrop',
  GlobalDragAndDropContribution,
  WorkbenchPhase.AfterRestore,
)

// The File → Open Recent submenu reflects IWorkspaceService.recent and only
// becomes useful once user-driven workspace state is in play, so register at
// AfterRestore alongside other UI-seeding contributions.
ContributionsRegistry.registerContribution(
  'workbench.contrib.workspaceRecentMenu',
  WorkspaceRecentMenuContribution,
  WorkbenchPhase.AfterRestore,
)

// Remember the last focused ordinary view per workspace so restart can land
// focus on it when there is no active editor. Registered before the focus
// restorer so the tracker listener is attached before restore lands focus.
ContributionsRegistry.registerContribution(
  'workbench.contrib.viewFocusMemory',
  ViewFocusMemoryContribution,
  WorkbenchPhase.AfterRestore,
)

// Runtime workspace switches restore editors/layout/terminal state asynchronously.
// Once that restore wave settles, focus the active editor when one exists, else
// the Explorer tree, so stale terminal focus cannot block global keybindings.
ContributionsRegistry.registerContribution(
  'workbench.contrib.workspaceFocusRestore',
  WorkspaceFocusRestoreContribution,
  WorkbenchPhase.AfterRestore,
)

// Transient focus pulse on views / editor groups. AfterRestore so the first
// render has mounted the overlays; it also seeds focus that was restored before
// the listeners attached.
ContributionsRegistry.registerContribution(
  'workbench.contrib.focusPulse',
  FocusPulseContribution,
  WorkbenchPhase.AfterRestore,
)

// Reveal Explorer whenever a folder is opened so the user sees the file tree.
ContributionsRegistry.registerContribution(
  'workbench.contrib.workspaceExplorerReveal',
  WorkspaceExplorerRevealContribution,
  WorkbenchPhase.AfterRestore,
)

// Keep the native window title in sync with the current workspace folder so
// Alt+Tab / the taskbar identifies each window by its workspace path.
ContributionsRegistry.registerContribution(
  'workbench.contrib.windowTitle',
  WindowTitleContribution,
  WorkbenchPhase.AfterRestore,
)

// Auto-reveal active editor's file in the Explorer + mark it as "active" in the
// tree. Runs AfterRestore so IEditorService + ExplorerTreeService are ready.
ContributionsRegistry.registerContribution(
  'workbench.contrib.explorerAutoReveal',
  ExplorerAutoRevealContribution,
  WorkbenchPhase.AfterRestore,
)

ContributionsRegistry.registerContribution(
  'workbench.contrib.explorerFocusRefresh',
  ExplorerFocusRefreshContribution,
  WorkbenchPhase.AfterRestore,
)

// Track recently opened files and provide quick-open access to them.
ContributionsRegistry.registerContribution(
  'workbench.contrib.recentFiles',
  RecentFilesContribution,
  WorkbenchPhase.AfterRestore,
)

// Bell icon with unread badge. AfterRestore so the status bar is live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.notificationStatus',
  NotificationStatusContribution,
  WorkbenchPhase.AfterRestore,
)

// Workspace Trust: Restricted Mode status entry + one-shot startup prompt.
// AfterRestore so the status bar + workspace are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.workspaceTrust',
  WorkspaceTrustContribution,
  WorkbenchPhase.AfterRestore,
)

// Extension-development mode: status-bar entry with the dev extension count.
// AfterRestore so the status bar is live and the host has started.
ContributionsRegistry.registerContribution(
  'workbench.contrib.extensionDevelopment',
  ExtensionDevelopmentContribution,
  WorkbenchPhase.AfterRestore,
)

// Auto-restart the extension host when a development extension's build output
// changes (debounced; gated on `extensions.autoRestartOnChange`). AfterRestore
// alongside the dev-mode status entry; the contribution self-gates on the
// extension-development window flag.
ContributionsRegistry.registerContribution(
  'workbench.contrib.extensionDevelopmentAutoReload',
  ExtensionDevelopmentAutoReloadContribution,
  WorkbenchPhase.AfterRestore,
)

// Extension update checks: 30s after restore, then every 12h, plus the Extensions
// Activity Bar badge. AfterRestore so the first check never competes with startup.
ContributionsRegistry.registerContribution(
  'workbench.contrib.extensionsUpdate',
  ExtensionsUpdateContribution,
  WorkbenchPhase.AfterRestore,
)

// Auto-update: prompt notifications driven by the main-side update state machine
// (the always-visible indicator lives in the title bar). AfterRestore so the
// notification service is live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.update',
  UpdateContribution,
  WorkbenchPhase.AfterRestore,
)

// Show "what's new" after an upgrade. AfterRestore so the editor area is mounted
// and activeGroup can host the tab.
ContributionsRegistry.registerContribution(
  'workbench.contrib.releaseNotes',
  ReleaseNotesContribution,
  WorkbenchPhase.AfterRestore,
)

// Live tail of main-side log writes into the active log Output channel.
// AfterRestore so the Output service and panel UI are already wired up.
ContributionsRegistry.registerContribution(
  'workbench.contrib.logTail',
  LogTailContribution,
  WorkbenchPhase.AfterRestore,
)

// The first Error log reveals the Output panel and activates the channel that
// emitted the error so failures do not stay hidden in the logs. Only the top
// window (focused, or last focused) reveals; other windows hold it pending and
// catch up when they become the top window.
ContributionsRegistry.registerContribution(
  'workbench.contrib.errorLogAutoReveal',
  ErrorLogAutoRevealContribution,
  WorkbenchPhase.AfterRestore,
)

ContributionsRegistry.registerContribution(
  'workbench.contrib.agentsSessionRestore',
  AgentsSessionRestoreContribution,
  WorkbenchPhase.AfterRestore,
)
ContributionsRegistry.registerContribution(
  'workbench.contrib.agentsSessionEditorLifecycle',
  AgentsSessionEditorLifecycleContribution,
  WorkbenchPhase.AfterRestore,
)
ContributionsRegistry.registerContribution(
  'workbench.contrib.agentsActiveSessionSync',
  AgentsActiveSessionSyncContribution,
  WorkbenchPhase.AfterRestore,
)

// Guard running ACP sessions on quit / close / reload / switch-workspace: prompt
// before interrupting them. AfterRestore so the session service + dialog are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.sessionShutdownParticipant',
  SessionShutdownParticipant,
  WorkbenchPhase.AfterRestore,
)

// Dirty trusted-view tabs get the same veto: the extension decides save /
// discard / cancel before the window goes away.
ContributionsRegistry.registerContribution(
  'workbench.contrib.trustedViewShutdownParticipant',
  TrustedViewShutdownParticipant,
  WorkbenchPhase.AfterRestore,
)

// OS-level desktop notifications when an Agent session needs attention while the
// window is blurred. AfterRestore so the host service + Sessions UI are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.agentNotification',
  AgentNotificationContribution,
  WorkbenchPhase.AfterRestore,
)

// Report this window's running/ask session counts to main for the cross-window
// title-bar pill. AfterRestore so the session service + IPC proxy are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.sessionStatusCounts',
  SessionStatusCountsContribution,
  WorkbenchPhase.AfterRestore,
)

// OS-level desktop notification when a new review enters the Swarm "Needs My
// Action" list while the window is blurred. Polls the dashboard on its own timer
// so it fires even when the (visible-only) Swarm view is closed. AfterRestore so
// the host service + swarm open actions are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.swarmReviewNotification',
  SwarmReviewNotificationContribution,
  WorkbenchPhase.AfterRestore,
)

// "Needs your action / completed / did not complete" toast for automated trigger
// runs, with an Open Session action. AfterRestore so the session + chat widget
// services are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.triggerRunNotification',
  TriggerRunNotificationContribution,
  WorkbenchPhase.AfterRestore,
)

// Permanent trigger-manager launcher in the status bar: "$(zap) N" while N
// triggers need the user, "$(sync~spin) N" while runs are active, "$(zap)"
// otherwise; clicking opens the manager. AfterRestore so the status bar is live
// and the trigger IPC proxy is connected.
ContributionsRegistry.registerContribution(
  'workbench.contrib.triggerManagerStatus',
  TriggerManagerStatusContribution,
  WorkbenchPhase.AfterRestore,
)

// First-run only: reveal the Sessions side bar so new users discover the editor's
// core feature. Self-gates on a GLOBAL storage flag. AfterRestore so layout
// visibility + view containers are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.firstRunAgentOnboarding',
  FirstRunAgentOnboardingContribution,
  WorkbenchPhase.AfterRestore,
)

// Navigation history (Alt+Left / Alt+Right). AfterRestore because cursor
// listeners attach via FileEditorRegistry events that only fire once Monaco
// editors mount, which happens after the editor area renders.
ContributionsRegistry.registerContribution(
  'workbench.contrib.history',
  HistoryContribution,
  WorkbenchPhase.AfterRestore,
)

// Startup performance: show total startup time in the status bar when it exceeds
// the configured threshold. AfterRestore so the renderer didMount mark is set and
// the status bar is live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.startupPerformanceStatus',
  StartupPerformanceStatusContribution,
  WorkbenchPhase.AfterRestore,
)

// Close editor tabs whose terminal process has exited. AfterRestore so editor
// groups are already rebuilt from storage.
ContributionsRegistry.registerContribution(
  'workbench.contrib.terminalEditorLifecycle',
  TerminalEditorLifecycleContribution,
  WorkbenchPhase.AfterRestore,
)

// Re-apply VSCode/user keybindings bound to monaco command ids once the monaco
// action bridge has run (those commands register lazily on monaco load, after
// the startup keybinding pass already skipped them). AfterRestore so the
// keybinding service is live; the actual reload waits on the bridge signal.
ContributionsRegistry.registerContribution(
  'workbench.contrib.monacoKeybindingSync',
  MonacoKeybindingSyncContribution,
  WorkbenchPhase.AfterRestore,
)

// Mirror `-command` disable entries (keybindings.json) onto Monaco's internal
// keybinding dispatch, so disabling a Monaco built-in default key (e.g.
// `-editor.action.insertCursorAbove`) actually frees the key instead of leaving
// Monaco's own dispatcher to consume it while the editor is focused. AfterRestore
// alongside the sync contribution; the actual work waits on the bridge signal.
ContributionsRegistry.registerContribution(
  'workbench.contrib.monacoDefaultKeybindingOverride',
  MonacoDefaultKeybindingOverrideContribution,
  WorkbenchPhase.AfterRestore,
)

// Mirrors all open editor documents into the trusted extension host so language
// plugins see workspace.textDocuments + onDidChangeTextDocument. AfterRestore so
// the editor service + Monaco models are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.documentSync',
  DocumentSyncContribution,
  WorkbenchPhase.AfterRestore,
)

// `files.autoSave` runtime: debounce content changes (afterDelay) and save on text
// blur (onFocusChange). AfterRestore so Monaco models/editors already exist; the
// contribution also catches models created later.
ContributionsRegistry.registerContribution(
  'workbench.contrib.autoSave',
  AutoSaveContribution,
  WorkbenchPhase.AfterRestore,
)

// Bridge the save flow to the trusted host's onWillSaveTextDocument listeners:
// run them before each file save and apply their edits (e.g. ESLint fix-all-on-
// save) to the model. AfterRestore so the host client + Monaco models are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.willSaveParticipant',
  WillSaveParticipantContribution,
  WorkbenchPhase.AfterRestore,
)

// Run configured source code actions (editor.codeActionsOnSave, e.g.
// source.organizeImports / source.fixAll) before each save, after the will-save
// listeners so those edits are already in the model. AfterRestore so monaco's
// code-action registry is live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.codeActionsOnSave',
  CodeActionsOnSaveContribution,
  WorkbenchPhase.AfterRestore,
)

// Bridge the save flow to the host's onDidSaveTextDocument listeners: after each
// file save lands on disk, flush the document mirror and push the notification.
ContributionsRegistry.registerContribution(
  'workbench.contrib.didSaveNotification',
  DidSaveNotificationContribution,
  WorkbenchPhase.AfterRestore,
)

// Paste-to-link enhancement for markdown: pasting a file uri-list inserts a
// markdown image/link, pasting a URL over a selection wraps it as `[sel](url)`,
// pasting a binary image writes it to `assets/` beside the file and embeds it.
// AfterRestore so monaco's language-features service is live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.markdownPaste',
  MarkdownPasteContribution,
  WorkbenchPhase.AfterRestore,
)

// Drop-to-link enhancement for markdown (drag counterpart of the paste contrib):
// dropping a file into a markdown editor inserts a markdown image/link; dropping
// a binary image writes it to `assets/` beside the file and embeds it. Monaco's
// per-model dropIntoEditor is enabled for markdown only (see FileEditor).
// AfterRestore so monaco's language-features service is live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.markdownDrop',
  MarkdownDropContribution,
  WorkbenchPhase.AfterRestore,
)

// Update markdown links when a file/folder is renamed or moved in the Explorer.
// AfterRestore so the explorer tree service + extension host + Monaco are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.markdownUpdateLinksOnRename',
  MarkdownUpdateLinksOnRenameContribution,
  WorkbenchPhase.AfterRestore,
)

// Keep open editor tabs pointing at the new path after an Explorer rename/move.
ContributionsRegistry.registerContribution(
  'workbench.contrib.retargetEditorsOnRename',
  RetargetEditorsOnRenameContribution,
  WorkbenchPhase.AfterRestore,
)

// Routes Monaco's cross-file "open this resource" hook (Go to Definition into
// another file) through the workbench editor service. AfterRestore so the editor
// service + Monaco are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.editorOpener',
  EditorOpenerContribution,
  WorkbenchPhase.AfterRestore,
)

// Make keyboard Enter inside the references peek follow to the target file
// (VSCode parity); standalone monaco only previews. AfterRestore so monaco +
// the editor opener handler it relies on are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.peekNavigation',
  PeekNavigationContribution,
  WorkbenchPhase.AfterRestore,
)

// Activity Bar badges: unsaved file count on the Explorer, changed file count on
// Source Control. AfterRestore so the editor service + SCM model are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.dirtyEditorsActivity',
  DirtyEditorsActivityContribution,
  WorkbenchPhase.AfterRestore,
)
ContributionsRegistry.registerContribution(
  'workbench.contrib.scmActivity',
  ScmActivityContribution,
  WorkbenchPhase.AfterRestore,
)
// Swarm "Needs My Action" count badge; the count itself is written by the view
// (while open) and the background notification poll (otherwise).
ContributionsRegistry.registerContribution(
  'workbench.contrib.swarmActivity',
  SwarmActivityContribution,
  WorkbenchPhase.AfterRestore,
)

// Keep the git extension host's active repo in sync with the SCM view's selected
// repo, so argument-less git commands (command palette / keybindings / status
// bar) target the repo the user is looking at. AfterRestore so the SCM model and
// command service are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.activeRepoSync',
  ActiveRepoSyncContribution,
  WorkbenchPhase.AfterRestore,
)

// Hydrate + persist the Outline view's user preferences (follow cursor / filter
// on type / sort order). AfterRestore so the storage service is live; hydration
// is fire-and-forget and the toolbar reads the observables once it mounts.
ContributionsRegistry.registerContribution(
  'workbench.contrib.outlineViewState',
  OutlineViewStateContribution,
  WorkbenchPhase.AfterRestore,
)

// Register the Timeline view's settings + hydrate/persist its Filter-by-Source
// exclusion set (workspace storage). Same phase/shape as the outline state.
ContributionsRegistry.registerContribution(
  'workbench.contrib.timelineViewState',
  TimelineViewStateContribution,
  WorkbenchPhase.AfterRestore,
)

// Open a file that was passed via CLI argv at cold-launch (e.g. Windows double-click)
// or pushed from the main process when a second instance launches with a file path.
// AfterRestore so the editor groups are already rebuilt and can accept openEditor.
ContributionsRegistry.registerContribution(
  'workbench.contrib.startupFile',
  StartupFileContribution,
  WorkbenchPhase.AfterRestore,
)

// Open a `universe-editor://` deep link (file-at-position, or a whitelisted
// configuration command). AfterRestore so editor groups + services are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.deepLink',
  DeepLinkContribution,
  WorkbenchPhase.AfterRestore,
)

// Resume a cross-worktree session this window was opened to follow (argv at
// cold-launch, or pushed over IPC when an existing window is focused).
// AfterRestore so the ACP session service + editor groups are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.startupSession',
  StartupSessionContribution,
  WorkbenchPhase.AfterRestore,
)

// Keep already-open session diff tabs in sync with the change tracker: when the
// agent edits a tracked file again, push the fresh baseline/current into the
// open DiffEditorInput so it refreshes in place instead of showing a stale
// snapshot. AfterRestore so the editor groups + ACP session service are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.sessionChangesDiffSync',
  SessionChangesDiffSyncContribution,
  WorkbenchPhase.AfterRestore,
)

// fs-watch fallback for the session diff: while a turn is running, disk
// changes the agent never reported (shell/terminal writes) are recorded as
// inferred "watched" entries with a git-HEAD baseline. AfterRestore so the
// watcher, session service and SCM command surface are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.sessionWatchedChanges',
  SessionWatchedChangesContribution,
  WorkbenchPhase.AfterRestore,
)

// Keep an open diff tab's modified side in sync with live edits to its file:
// subscribe the diff to its originalUri's shared Monaco model so editing the file
// (after switching back, or side-by-side in a split group) refreshes the diff in
// place — including unsaved edits. AfterRestore so the editor groups are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.diffLiveContentSync',
  DiffLiveContentSyncContribution,
  WorkbenchPhase.AfterRestore,
)

// Warn when a model opens with Monaco's large-file optimizations active
// (tokenization / wrapping / folding / codelens / word highlight / sticky
// scroll off — the shut-off itself is Monaco core) and offer the force-enable
// escape hatch. AfterRestore so the notification service is live; the registry
// subscription costs nothing until the first model appears.
ContributionsRegistry.registerContribution(
  'workbench.contrib.largeFileOptimizations',
  LargeFileOptimizationsContribution,
  WorkbenchPhase.AfterRestore,
)

// Watchdog for slow active-editor switches: warns with long-task + named-phase
// attribution when a switch freezes the main thread past the threshold, so
// intermittent jank on huge files leaves a diagnosable trace in the window log.
// AfterRestore so the editor service is live; measurement only — no UI.
ContributionsRegistry.registerContribution(
  'workbench.contrib.tabSwitchPerf',
  TabSwitchPerfContribution,
  WorkbenchPhase.AfterRestore,
)

// Always-on responsiveness floor: Event Timing aggregation + slow-interaction
// warn lines with phase/LoAF attribution, gated on performance.responsiveness.*
// (default on, release included — passive observers cost ~nothing). Same phase
// as the tab-switch watchdog; measurement only, no UI.
ContributionsRegistry.registerContribution(
  'workbench.contrib.interactionPerf',
  InteractionPerfContribution,
  WorkbenchPhase.AfterRestore,
)

// TextMate tokenization: binds contributed grammars into monaco's
// TokenizationRegistry once monaco signals "loaded" (models opened earlier
// transparently swap from Monarch to TextMate when the factories land).
// AfterRestore so the DI container + extension translation pipeline are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.textMate',
  TextMateContribution,
  WorkbenchPhase.AfterRestore,
)

// Cold-start language association race: editors restore (and resolve their
// language) before extensions contribute `contributes.languages`, so a purely
// contributed association lands as plaintext. Re-resolve open plaintext models
// whenever language registrations change (VSCode re-resolves too).
ContributionsRegistry.registerContribution(
  'workbench.contrib.modelLanguageResync',
  ModelLanguageResyncContribution,
  WorkbenchPhase.AfterRestore,
)

// Remote-ssh status bar entry (`SSH: <authority>`) + `remoteAuthority` context
// key, shown while the current workspace folder is remote — or while THIS
// window's own connect is in flight. AfterRestore so the status bar + workspace
// service are live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.remoteStatus',
  RemoteStatusContribution,
  WorkbenchPhase.AfterRestore,
)

// Transparent-reconnection UX: progress toast while reconnecting, brief
// "Reconnected" on success, error toast with Retry / Close on failure. Only
// reacts to the current remote-ssh authority. AfterRestore so the notification
// service is live.
ContributionsRegistry.registerContribution(
  'workbench.contrib.remoteReconnectionUx',
  RemoteReconnectionUxContribution,
  WorkbenchPhase.AfterRestore,
)
