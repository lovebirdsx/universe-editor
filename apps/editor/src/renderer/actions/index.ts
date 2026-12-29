/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Built-in Action2 registrations. Imported for side-effect during bootstrap.
 *--------------------------------------------------------------------------------------------*/

import { registerAction2 } from '@universe-editor/platform'
import {
  ClosePendingDiffAction,
  ChangesReviewNextChangeAction,
  ChangesReviewPreviousChangeAction,
  GoToNextDifferenceAction,
  GoToPreviousDifferenceAction,
  OpenChangesReviewAction,
  OpenDiffAction,
  OpenDiffSourceFileAction,
  OpenPendingDiffAction,
  OpenScmGroupReviewAction,
  OpenTextSnapshotAction,
  OpenWebviewDiffAction,
} from './diffActions.js'
import { FocusCommitChangesAction, ShowCommitChangesAction } from './commitChangesActions.js'
import {
  CloseDirtyDiffPeekAction,
  GoToNextChangeAction,
  GoToPreviousChangeAction,
  OpenChangesAction,
  ShowChangeAtCursorAction,
} from './dirtyDiffActions.js'
import {
  GoToNextMergeConflictAction,
  GoToPreviousMergeConflictAction,
} from './mergeConflictActions.js'
import { CompleteMergeAction, OpenMergeEditorAction } from './mergeActions.js'
import {
  GetActiveEditorFileAction,
  GetConfigurationAction,
  OpenFileAction as OpenFileFromExtensionAction,
  OpenFileAtAction,
  OpenFolderFromExtensionAction,
  OpenFolderInNewWindowFromExtensionAction,
  SetContextAction,
  ShowSystemNotificationAction,
  UpdateConfigurationAction,
  WriteClipboardAction,
} from './extensionApiActions.js'
import {
  ShowCommandsAction,
  ShowExplorerAction,
  ShowExtensionsViewAction,
  ShowScmAction,
  FocusOutlineAction,
  ToggleActivityBarVisibilityAction,
  TogglePanelAction,
  ToggleMaximizedPanelAction,
  ToggleSecondarySidebarVisibilityAction,
  ToggleSidebarVisibilityAction,
  IncreaseViewWidthAction,
  DecreaseViewWidthAction,
  IncreaseViewHeightAction,
  DecreaseViewHeightAction,
} from './layoutActions.js'
import {
  CloseActiveEditorAction,
  CloseActivePinnedEditorAction,
  CloseAllEditorsAction,
  CloseEditorsInGroupAction,
  CloseEditorsToTheLeftAction,
  CloseEditorsToTheRightAction,
  CloseOtherEditorsAction,
  CloseUnmodifiedEditorsAction,
  FirstEditorInGroupAction,
  FocusAboveGroupAction,
  FocusActiveEditorGroupAction,
  FocusBelowGroupAction,
  FocusFirstGroupAction,
  FocusLastGroupAction,
  FocusLeftGroupAction,
  FocusNextGroupAction,
  FocusPreviousGroupAction,
  FocusRightGroupAction,
  LastEditorInGroupAction,
  MoveEditorLeftInGroupAction,
  MoveEditorRightInGroupAction,
  MoveEditorToAboveGroupAction,
  MoveEditorToBelowGroupAction,
  MoveEditorToLeftGroupAction,
  MoveEditorToNextGroupAction,
  MoveEditorToPreviousGroupAction,
  MoveEditorToRightGroupAction,
  NextEditorAction,
  PinEditorAction,
  PreviousEditorAction,
  QuickOpenRecentEditorAction,
  QuickOpenRecentEditorReverseAction,
  ReopenClosedEditorAction,
  SplitEditorDownAction,
  SplitEditorLeftAction,
  SplitEditorRightAction,
  SplitEditorUpAction,
  ToggleEditorGroupLockAction,
  ToggleMinimapAction,
  ToggleWordWrapAction,
  UnpinEditorAction,
} from './editorActions.js'
import {
  CopyEditorGroupToNewWindowAction,
  CopyEditorGroupToWindowAction,
  CopyEditorToNewWindowAction,
  CopyEditorToWindowAction,
  MoveEditorGroupToMainWindowAction,
  MoveEditorGroupToNewWindowAction,
  MoveEditorGroupToWindowAction,
  MoveEditorToMainWindowAction,
  MoveEditorToNewWindowAction,
  MoveEditorToWindowAction,
  NewEmptyEditorWindowAction,
  RestoreEditorsToMainWindowAction,
} from './auxiliaryEditorActions.js'
import {
  ConfigureDisplayLanguageAction,
  FocusSettingsListAction,
  FocusSettingsSearchAction,
  OpenKeybindingsEditorAction,
  OpenKeybindingsJsonAction,
  OpenSettingsAction,
  OpenSettingsJsonAction,
  OpenUpdateConfigJsonAction,
  OpenVSCodeKeybindingsJsonAction,
  OpenVSCodeSettingsJsonAction,
  OpenWorkspaceSettingsAction,
  OpenWorkspaceSettingsJsonAction,
  SelectColorThemeAction,
  SelectFileIconThemeAction,
  SelectProductIconThemeAction,
} from './preferencesActions.js'
import {
  OpenConfigLocationFolderAction,
  ResetConfigLocationAction,
  SetConfigLocationAction,
} from './configLocationActions.js'
import {
  OpenMobileDevicesSettingsAction,
  OpenMobileGatewayConfigJsonAction,
} from './mobileActions.js'
import { keybindingsEditorActions } from './keybindingsEditorActions.js'
import {
  AboutAction,
  CloseWindowAction,
  ExitAction,
  NewWindowAction,
  OpenFolderInNewWindowAction,
  OpenInstallFolderAction,
  OpenUserDataFolderAction,
  ReloadWindowAction,
  SwitchWindowAction,
  ToggleDevToolsAction,
} from './windowActions.js'
import {
  ClearRecentWorkspacesAction,
  CloseFolderAction,
  OpenFolderAction,
  OpenRecentAction,
  OpenWorkspaceInCurrentWindowAction,
  OpenWorkspaceInNewWindowAction,
  OpenWorkspaceInVSCodeAction,
  RemoveRecentWorkspaceAction,
} from './workspaceActions.js'
import { ZoomInAction, ZoomOutAction, ResetZoomAction } from './zoomActions.js'
import { SaveAllFilesAction, SaveFileAction, SaveFileAsAction } from './fileSaveActions.js'
import { NewFileAction, NewFolderAction, NewUntitledFileAction } from './fileCreateActions.js'
import { DeleteFileAction, RenameFileAction } from './fileMutateActions.js'
import {
  ClearRecentFilesAction,
  GoToFileAction,
  OpenFileAction,
  OpenTimelineAction,
  OpenWithDefaultAppAction,
  RefreshExplorerAction,
} from './fileOpenActions.js'
import { ExplorerOpenPreviewAction } from './explorerPreviewActions.js'
import {
  RevealActiveFileInExplorerAction,
  RevealInExplorerAction,
  RevealInOSExplorerAction,
} from './revealActions.js'
import {
  CopyEditorNameAction,
  CopyFileNameAction,
  CopyFilePathAction,
  CopyFileRelativePathAction,
} from './fileCopyActions.js'
import {
  CompareSelectedAction,
  CompareWithSelectedAction,
  SelectForCompareAction,
} from './fileCompareActions.js'
import {
  CancelCutExplorerFileAction,
  CopyExplorerFileAction,
  CutFileAction,
  DuplicateFileAction,
  MoveFileAction,
  PasteExplorerFileAction,
} from './fileClipboardActions.js'
import { CancelExplorerMultiSelectionAction } from './explorerSelectionActions.js'
import {
  NewTerminalAction,
  SplitTerminalAction,
  OpenInTerminalAction,
  ToggleTerminalAction,
  OpenTerminalInEditorAction,
  FocusTerminalPanelAction,
} from './terminalActions.js'
import {
  FindInFileAction,
  FindInFilesAction,
  FindInFolderAction,
  FindNextAction,
  FindPreviousAction,
  FindReplaceInFileAction,
  QuickTextSearchAction,
} from './searchActions.js'
import { FindWordAtCursorNextAction, FindWordAtCursorPreviousAction } from './findWordActions.js'
import { ChangeLanguageModeAction } from './languageModeActions.js'
import {
  ShowActiveVimKeymapAction,
  ShowVimCheatSheetAction,
  ToggleVimModeAction,
} from './vimActions.js'
import { FOCUS_SURFACE_ACTIONS } from './focusSurfaceActions.js'
import { VIM_SURFACE_ACTIONS } from './vimSurfaceActions.js'
import { TERMINAL_NORMAL_ACTIONS } from './terminalNormalActions.js'
import { CloseQuickInputAction } from './quickInputActions.js'
import {
  FocusNextPartAction,
  FocusPreviousPartAction,
  NavigateDownAction,
  NavigateLeftAction,
  NavigateRightAction,
  NavigateUpAction,
} from './focusActions.js'
import { ClearHistoryAction, GoBackAction, GoForwardAction } from './historyActions.js'
import { GoToWorkspaceSymbolAction, GoToFileSymbolAction } from './gotoSymbolActions.js'
import { gotoLocationActions } from './gotoLocationActions.js'
import {
  ClearAllNotificationsAction,
  TestNotificationAction,
  ToggleNotificationsCenterAction,
} from './notificationActions.js'
import { ReopenWithAction } from './editorResolverActions.js'
import {
  NextViewContainerAction,
  PreviousViewContainerAction,
  ResetViewLocationsAction,
} from './viewActions.js'
import {
  PickModelAction,
  ManageModelsAction,
  OpenAiSettingsJsonAction,
  SetApiKeyAction,
  ClearApiKeyAction,
} from './aiActions.js'
import {
  TriggerInlineCompletionAction,
  CommitInlineCompletionAction,
  JumpToNextInlineEditAction,
  ToggleInlineCompletionInEditorAction,
  ToggleInlineCompletionInSessionAction,
  PickInlineCompletionModelAction,
} from './inlineCompletionActions.js'
import { PickCommitModelAction, RevealScmAction } from './commitMessageActions.js'
import { PickSessionTitleModelAction } from './sessionTitleActions.js'
import {
  ViewGitGraphAction,
  GitGraphFocusSearchAction,
  GitGraphRefreshAction,
  GitGraphToggleRemoteBranchesAction,
  GitGraphLoadAllAction,
  GitGraphCommitBatchAction,
  OpenGitGraphFromExtensionAction,
} from './gitGraphActions.js'
import {
  ViewPerforceGraphAction,
  PerforceGraphFocusSearchAction,
  PerforceGraphRefreshAction,
  PerforceGraphQuerySyncPointAction,
  PerforceGraphRevealSyncPointAction,
  OpenPerforceGraphFromExtensionAction,
  ViewPerforceFileHistoryAction,
} from './perforceGraphActions.js'
import {
  ViewPerforceSyncHistoryAction,
  ExportPerforceSyncHistoryAction,
  WorkbenchPerforceSyncHistoryRecordedAction,
} from './perforceSyncHistoryActions.js'
import { SwitchScmRepoAction } from './scmActions.js'
import { ScmOpenFileAction, ScmOpenPreviewAction } from './scmResourceActions.js'
import {
  OpenSwarmReviewsAction,
  OpenSwarmReviewAction,
  OpenSwarmReviewByIdAction,
  WorkbenchOpenSwarmReviewAction,
  WorkbenchOpenSwarmReviewsAction,
  WorkbenchSwarmPollTickAction,
  RefreshSwarmReviewsAction,
  FocusSwarmChangesAction,
  JumpToSwarmChangesAction,
} from './swarmActions.js'
import {
  ToggleBlameEditorDecorationAction,
  ToggleBlameStatusBarItemAction,
} from './scmBlameActions.js'
import {
  ShowStartupPerformanceAction,
  ShowInteractionPerformanceAction,
} from './performanceActions.js'
import {
  OpenProcessExplorerAction,
  KillProcessAction,
  ForceKillProcessAction,
  CopyProcessAction,
  CopyAllProcessesAction,
} from './processExplorerActions.js'
import { ToggleKeybindingsTroubleshootingAction } from './developerActions.js'
import {
  OpenDocsAction,
  OpenEditorGuideAction,
  OpenAgentGuideAction,
  OpenExtensionDocsAction,
  OpenHeapSnapshotsFolderAction,
  ReportIssueAction,
  ExportDiagnosticsAction,
  ReloadWindowForMemoryDiagnosisAction,
  StartHeapSnapshotDiagnosticsAction,
  StopHeapSnapshotDiagnosticsAction,
} from './helpActions.js'
import {
  OpenMarkdownPreviewAction,
  OpenMarkdownPreviewToSideAction,
  OpenMarkdownSourceAction,
  MarkdownPreviewFindAction,
  MarkdownPreviewFindNextAction,
  MarkdownPreviewFindPreviousAction,
  MarkdownPreviewFindCloseAction,
  MarkdownPreviewLinkHintsAction,
  MarkdownPreviewLinkHintsToSideAction,
  MarkdownPreviewLinkHintsToNewWindowAction,
  MarkdownPreviewHelpAction,
} from './markdownActions.js'
import {
  OpenHtmlPreviewAction,
  OpenHtmlPreviewToSideAction,
  OpenHtmlSourceAction,
} from './htmlPreviewActions.js'
import { FindMarkdownFileReferencesAction } from './markdownFileReferencesActions.js'
import { FindTypeScriptFileReferencesAction } from './typescriptFileReferencesActions.js'
import { ShowJsonSchemaAction } from './jsonSchemaActions.js'
import {
  ConfirmTriggerActivationAction,
  ListTriggersAction,
  OpenTriggerManagerAction,
  OpenTriggersConfigAction,
  PauseAllTriggersAction,
  PauseTriggerAction,
  RemoveTriggerWorkspaceAction,
  ResumeAllTriggersAction,
  ResumeTriggerAction,
  RerunRunAction,
  RunTriggerNowAction,
  ShowTriggersLogAction,
  ViewTriggerReportAction,
} from './triggerActions.js'
import {
  CheckForUpdatesAction,
  DownloadUpdateAction,
  InstallUpdateAction,
} from './updateActions.js'
import { ShowReleaseNotesAction } from './helpActions.js'
import {
  MarkBugRecordingStepAction,
  StartBugRecordingAction,
  StopBugRecordingAction,
} from './bugRecordingActions.js'
import {
  ClearOutputAction,
  EmitTestErrorLogAction,
  OpenActiveLogFileAction,
  OpenLogFileAction,
  OpenLogsFolderAction,
  RefreshLogOutputAction,
  SetLogLevelAction,
  ShowLogsAction,
  ShowOutputChannelAction,
  ToggleOutputAction,
  ToggleOutputAutoScrollAction,
} from './logActions.js'
import {
  CancelAgentTurnAction,
  ClearAgentSessionHistoryAction,
  CopyAgentSessionPathAction,
  FocusAgentInputAction,
  FocusAgentTimelineAction,
  FocusNextAcpTimelineItemAction,
  FocusNextSubagentCardAction,
  FocusPreviousAcpTimelineItemAction,
  FocusPreviousSubagentCardAction,
  ForkAgentSessionAction,
  GoToParentSessionAction,
  NewAgentSessionAction,
  NewAgentSessionInCurrentEditorAction,
  NewAgentSessionInFolderAction,
  NewAgentSessionWithScopeAction,
  NewSideTaskAction,
  OpenAcpMcpSettingsAction,
  OpenAcpToolCallFileAction,
  OpenAcpToolCallFileToSideAction,
  OpenAcpToolCallPreviewAction,
  OpenAcpToolCallPreviewToSideAction,
  OpenAgentSettingsAction,
  OpenClaudeConfigAction,
  OpenCodexConfigAction,
  OpenAgentViewAction,
  OpenSideTaskAction,
  RefreshAgentSessionsAction,
  RenameAgentSessionAction,
  ResumeAgentSessionAction,
  RevealAgentSessionInOSAction,
  RewindAgentSessionAction,
  ArchiveAgentSessionAction,
  AutoRenameAgentSessionAction,
  DeleteAgentSessionAction,
  UnarchiveAgentSessionAction,
  PinAgentSessionAction,
  UnpinAgentSessionAction,
  ScrollAcpTimelinePageDownAction,
  ScrollAcpTimelinePageUpAction,
  FocusBottomAcpTimelineAction,
  FocusDeeperAcpTimelineItemAction,
  FocusOuterAcpTimelineItemAction,
  FocusTopAcpTimelineAction,
  JumpToAcpPlanAction,
  ShowAcpSessionChangesAction,
  FocusSessionChangesAction,
  SelectAgentAction,
  SelectAgentModeAction,
  SelectAgentModelAction,
  SelectAgentThoughtLevelAction,
  ActivateAgentConfigEntryAction,
  ConfigureAiFixAction,
  ConfigureSideTaskModelAction,
  ToggleAcpTimelineItemCollapseAction,
  ToggleAcpTimelineCardSubtreeAction,
  ToggleAgentFocusAction,
  CycleAcpTimelineCollapseAction,
  ScrollAcpTimelineUpAction,
  ScrollAcpTimelineDownAction,
  ScrollAcpTimelineToTopAction,
  ScrollAcpTimelineToBottomAction,
  SwitchSessionAction,
  SwitchSessionReverseAction,
  CopyFocusedAcpMessageAction,
  CopySelectedTextAction,
  CopyAcpImageAction,
  CopyAcpResourcePathAction,
  CopyAcpContextTextAction,
  CopyAcpReferenceAction,
  CopyAcpMessageAsImageAction,
  CopyAcpSubAgentTranscriptAction,
  SelectNextAcpPromptSuggestionAction,
  SelectPreviousAcpPromptSuggestionAction,
  AcceptAcpPromptSuggestionAction,
  HideAcpPromptSuggestionAction,
  UndoPromptImageAction,
  RedoPromptImageAction,
  ChatFindAction,
  ChatFindNextAction,
  ChatFindPreviousAction,
  ChatFindCloseAction,
  AgentCardVimNormalAction,
  AgentCardVimJumpAction,
  AgentCardVimVisualAction,
  AgentCardVimVisualLineAction,
  QuoteSelectionToInputAction,
} from './agentActions.js'
import { agentContextActions } from './agentContextActions.js'
import { OpenMcpDebuggerAction } from './mcpDebugActions.js'
import {
  ToggleSessionBookmarkActions,
  JumpToSessionBookmarkActions,
  ListSessionBookmarksAction,
  ClearSessionBookmarksAction,
} from './agentBookmarkActions.js'
import {
  OutlineNavigateUpAction,
  OutlineNavigateDownAction,
  OutlineNavigateLeftAction,
  OutlineNavigateRightAction,
} from './outlineActions.js'
import {
  BreadcrumbsFocusAction,
  BreadcrumbsFocusAndSelectAction,
  BreadcrumbsFocusNextAction,
  BreadcrumbsFocusPreviousAction,
  BreadcrumbsRevealFocusedAction,
  BreadcrumbsSelectEditorAction,
  BreadcrumbsSelectFocusedAction,
  BreadcrumbsToggleAction,
} from './breadcrumbsActions.js'
import {
  UndoExplorerFileOperationAction,
  RedoExplorerFileOperationAction,
} from './explorerUndoActions.js'
import {
  AddFolderToFocusAction,
  AddFoldersToFocusAction,
  ClearFocusScopeAction,
  FocusOnFolderAction,
  ManageFocusScopeAction,
  RemoveFolderFromFocusAction,
} from './focusScopeActions.js'
import {
  CheckForExtensionUpdatesAction,
  DisableExtensionForWorkspaceAction,
  DisableExtensionGloballyAction,
  EnableExtensionForWorkspaceAction,
  EnableExtensionGloballyAction,
  InstallExtensionFromVsixAction,
  RestartExtensionHostAction,
  ShowExtensionsAction,
  UninstallExtensionAction,
  UpdateAllExtensionsAction,
} from './extensionsActions.js'
import {
  GrantWorkspaceTrustAction,
  ManageWorkspaceTrustAction,
  RevokeWorkspaceTrustAction,
} from './workspaceTrustActions.js'
import {
  CloseConnectionAction,
  ConnectToHostAction,
  ConnectToWslAction,
  OpenFolderOnHostAction,
  RemoveManualHostAction,
  ResumeConnectionAction,
  RetryConnectionAction,
  StopRemoteServerAction,
} from './remoteActions.js'

// Layout
registerAction2(ToggleActivityBarVisibilityAction)
registerAction2(ToggleSidebarVisibilityAction)
registerAction2(ToggleSecondarySidebarVisibilityAction)
registerAction2(TogglePanelAction)
registerAction2(ToggleMaximizedPanelAction)
registerAction2(IncreaseViewWidthAction)
registerAction2(DecreaseViewWidthAction)
registerAction2(IncreaseViewHeightAction)
registerAction2(DecreaseViewHeightAction)
registerAction2(ShowCommandsAction)
registerAction2(ShowExplorerAction)
registerAction2(ShowScmAction)
registerAction2(ShowExtensionsViewAction)
registerAction2(FocusOutlineAction)

// Editor — view
registerAction2(ToggleMinimapAction)
registerAction2(ToggleWordWrapAction)
registerAction2(ChangeLanguageModeAction)
registerAction2(ToggleVimModeAction)
registerAction2(ShowActiveVimKeymapAction)
registerAction2(ShowVimCheatSheetAction)

// Global Vim surface commands, focus commands and terminal Normal Mode ids are
// registered once here so later work packages never touch this file again.
for (const action of VIM_SURFACE_ACTIONS) registerAction2(action)
for (const action of FOCUS_SURFACE_ACTIONS) registerAction2(action)
for (const action of TERMINAL_NORMAL_ACTIONS) registerAction2(action)

// Editor — close
registerAction2(CloseActiveEditorAction)
registerAction2(MoveEditorToNewWindowAction)
registerAction2(MoveEditorToWindowAction)
registerAction2(MoveEditorToMainWindowAction)
registerAction2(CopyEditorToNewWindowAction)
registerAction2(CopyEditorToWindowAction)
registerAction2(MoveEditorGroupToNewWindowAction)
registerAction2(MoveEditorGroupToWindowAction)
registerAction2(MoveEditorGroupToMainWindowAction)
registerAction2(CopyEditorGroupToNewWindowAction)
registerAction2(CopyEditorGroupToWindowAction)
registerAction2(NewEmptyEditorWindowAction)
registerAction2(RestoreEditorsToMainWindowAction)
registerAction2(CloseAllEditorsAction)
registerAction2(CloseOtherEditorsAction)
registerAction2(CloseEditorsToTheRightAction)
registerAction2(CloseEditorsToTheLeftAction)
registerAction2(CloseUnmodifiedEditorsAction)
registerAction2(CloseEditorsInGroupAction)
registerAction2(ReopenClosedEditorAction)
registerAction2(CloseActivePinnedEditorAction)

// Editor — pin (sticky tabs)
registerAction2(PinEditorAction)
registerAction2(UnpinEditorAction)

// Editor — tab navigation
registerAction2(NextEditorAction)
registerAction2(PreviousEditorAction)
registerAction2(QuickOpenRecentEditorAction)
registerAction2(QuickOpenRecentEditorReverseAction)
registerAction2(FirstEditorInGroupAction)
registerAction2(LastEditorInGroupAction)
registerAction2(MoveEditorLeftInGroupAction)
registerAction2(MoveEditorRightInGroupAction)

// Editor — split
registerAction2(SplitEditorRightAction)
registerAction2(SplitEditorDownAction)
registerAction2(SplitEditorLeftAction)
registerAction2(SplitEditorUpAction)

// Editor — group lock
registerAction2(ToggleEditorGroupLockAction)

// Editor — group focus
registerAction2(FocusNextGroupAction)
registerAction2(FocusPreviousGroupAction)
registerAction2(FocusFirstGroupAction)
registerAction2(FocusLastGroupAction)
registerAction2(FocusActiveEditorGroupAction)
registerAction2(FocusLeftGroupAction)
registerAction2(FocusRightGroupAction)
registerAction2(FocusAboveGroupAction)
registerAction2(FocusBelowGroupAction)

// Focus — cross-part navigation
registerAction2(FocusNextPartAction)
registerAction2(FocusPreviousPartAction)
registerAction2(NavigateLeftAction)
registerAction2(NavigateRightAction)
registerAction2(NavigateUpAction)
registerAction2(NavigateDownAction)

// History — back/forward navigation
registerAction2(GoBackAction)
registerAction2(GoForwardAction)
registerAction2(ClearHistoryAction)

// Go — symbol navigation
registerAction2(GoToWorkspaceSymbolAction)
registerAction2(GoToFileSymbolAction)

// Go — location navigation (Monaco goto/peek definition, type, impl, references)
for (const action of gotoLocationActions) registerAction2(action)

// Editor — move editor to group
registerAction2(MoveEditorToLeftGroupAction)
registerAction2(MoveEditorToRightGroupAction)
registerAction2(MoveEditorToAboveGroupAction)
registerAction2(MoveEditorToBelowGroupAction)
registerAction2(MoveEditorToNextGroupAction)
registerAction2(MoveEditorToPreviousGroupAction)

// Preferences
registerAction2(OpenSettingsAction)
registerAction2(FocusSettingsSearchAction)
registerAction2(FocusSettingsListAction)
registerAction2(OpenKeybindingsEditorAction)
registerAction2(OpenSettingsJsonAction)
registerAction2(OpenKeybindingsJsonAction)
registerAction2(OpenUpdateConfigJsonAction)
registerAction2(OpenVSCodeKeybindingsJsonAction)
registerAction2(OpenVSCodeSettingsJsonAction)
registerAction2(ConfigureDisplayLanguageAction)
registerAction2(OpenWorkspaceSettingsAction)
registerAction2(OpenWorkspaceSettingsJsonAction)
registerAction2(SelectColorThemeAction)
registerAction2(SelectFileIconThemeAction)
registerAction2(SelectProductIconThemeAction)
registerAction2(SetConfigLocationAction)
registerAction2(OpenConfigLocationFolderAction)
registerAction2(ResetConfigLocationAction)

// Mobile gateway
registerAction2(OpenMobileDevicesSettingsAction)
registerAction2(OpenMobileGatewayConfigJsonAction)

// Keyboard Shortcuts editor — in-editor commands (enter/delete/ctrl+c/escape/
// ctrl+f/ctrl+down/alt+k/alt+p, chords ctrl+k ctrl+a|ctrl+e). Their explicit
// weight above WorkbenchContrib beats same-key global bindings (Find,
// focus-editor-group Escape, Explorer copy/delete) whenever the keybindings
// editor when-clauses hold, regardless of registration order.
for (const action of keybindingsEditorActions) registerAction2(action)

// Workspace
registerAction2(OpenFolderAction)
registerAction2(OpenRecentAction)
registerAction2(ClearRecentWorkspacesAction)
registerAction2(RemoveRecentWorkspaceAction)
registerAction2(OpenWorkspaceInCurrentWindowAction)
registerAction2(OpenWorkspaceInNewWindowAction)
registerAction2(CloseFolderAction)
registerAction2(OpenWorkspaceInVSCodeAction)

// Files
registerAction2(SaveFileAction)
registerAction2(SaveFileAsAction)
registerAction2(SaveAllFilesAction)
registerAction2(GoToFileAction)
registerAction2(OpenFileAction)
registerAction2(ClearRecentFilesAction)
registerAction2(NewUntitledFileAction)
registerAction2(NewFileAction)
registerAction2(NewFolderAction)
registerAction2(RenameFileAction)
registerAction2(DeleteFileAction)
registerAction2(OpenWithDefaultAppAction)
registerAction2(ExplorerOpenPreviewAction)
registerAction2(OpenTimelineAction)
registerAction2(RefreshExplorerAction)
registerAction2(RevealInExplorerAction)
registerAction2(RevealActiveFileInExplorerAction)
registerAction2(RevealInOSExplorerAction)
registerAction2(CopyFileNameAction)
registerAction2(CopyEditorNameAction)
registerAction2(CopyFilePathAction)
registerAction2(CopyFileRelativePathAction)
registerAction2(SelectForCompareAction)
registerAction2(CompareWithSelectedAction)
registerAction2(CompareSelectedAction)
registerAction2(CutFileAction)
registerAction2(CopyExplorerFileAction)
registerAction2(PasteExplorerFileAction)
registerAction2(CancelCutExplorerFileAction)
registerAction2(CancelExplorerMultiSelectionAction)
registerAction2(DuplicateFileAction)
registerAction2(MoveFileAction)

// Window / Help
registerAction2(NewWindowAction)
registerAction2(ReloadWindowAction)
registerAction2(CloseWindowAction)
registerAction2(OpenFolderInNewWindowAction)
registerAction2(SwitchWindowAction)
registerAction2(ExitAction)
registerAction2(ToggleDevToolsAction)

// Window — zoom (ctrl+= / ctrl+- / ctrl+0)
registerAction2(ZoomInAction)
registerAction2(ZoomOutAction)
registerAction2(ResetZoomAction)
registerAction2(AboutAction)
registerAction2(OpenDocsAction)
registerAction2(OpenEditorGuideAction)
registerAction2(OpenAgentGuideAction)
registerAction2(OpenExtensionDocsAction)
registerAction2(OpenUserDataFolderAction)
registerAction2(OpenInstallFolderAction)
registerAction2(ShowLogsAction)
registerAction2(RefreshLogOutputAction)
registerAction2(OpenActiveLogFileAction)
registerAction2(OpenLogFileAction)
registerAction2(OpenLogsFolderAction)
registerAction2(SetLogLevelAction)
registerAction2(EmitTestErrorLogAction)
registerAction2(ShowOutputChannelAction)
registerAction2(ClearOutputAction)
registerAction2(ToggleOutputAction)
registerAction2(ToggleOutputAutoScrollAction)

// Search
registerAction2(FindInFilesAction)
registerAction2(FindInFolderAction)
registerAction2(QuickTextSearchAction)
registerAction2(FindInFileAction)
registerAction2(FindReplaceInFileAction)
registerAction2(FindNextAction)
registerAction2(FindPreviousAction)
registerAction2(FindWordAtCursorNextAction)
registerAction2(FindWordAtCursorPreviousAction)

// Quick Input — `escape` binding gates on `quickInputVisible` and carries an
// explicit higher weight, so it wins regardless of registration order.
registerAction2(CloseQuickInputAction)

// Notifications
registerAction2(ToggleNotificationsCenterAction)
registerAction2(ClearAllNotificationsAction)
registerAction2(TestNotificationAction)

// Editor resolver
registerAction2(ReopenWithAction)

// Views — reset view locations (move is via drag & drop)
registerAction2(ResetViewLocationsAction)
// Views — ctrl+pageup/pagedown cycle the view containers of the focused
// SideBar / SecondarySideBar / Panel. The explicit higher weight beats
// nextEditor/previousEditor on the same keys whenever a view-container part
// holds focus, regardless of registration order; with editor-area focus the
// when-clause fails and editor cycling is unaffected.
registerAction2(NextViewContainerAction)
registerAction2(PreviousViewContainerAction)

// AI
registerAction2(PickModelAction)
registerAction2(ManageModelsAction)
registerAction2(OpenAiSettingsJsonAction)
registerAction2(SetApiKeyAction)
registerAction2(ClearApiKeyAction)
registerAction2(TriggerInlineCompletionAction)
registerAction2(CommitInlineCompletionAction)
registerAction2(JumpToNextInlineEditAction)
registerAction2(ToggleInlineCompletionInEditorAction)
registerAction2(ToggleInlineCompletionInSessionAction)
registerAction2(PickInlineCompletionModelAction)
registerAction2(PickCommitModelAction)
registerAction2(RevealScmAction)
registerAction2(PickSessionTitleModelAction)

// Git Graph
registerAction2(ViewGitGraphAction)
registerAction2(GitGraphFocusSearchAction)
registerAction2(GitGraphRefreshAction)
registerAction2(GitGraphToggleRemoteBranchesAction)
registerAction2(GitGraphLoadAllAction)
registerAction2(GitGraphCommitBatchAction)

// Perforce Graph
registerAction2(ViewPerforceGraphAction)
registerAction2(PerforceGraphFocusSearchAction)
registerAction2(PerforceGraphRefreshAction)
registerAction2(PerforceGraphQuerySyncPointAction)
registerAction2(PerforceGraphRevealSyncPointAction)
registerAction2(ViewPerforceFileHistoryAction)
// Perforce Sync History
registerAction2(ViewPerforceSyncHistoryAction)
registerAction2(ExportPerforceSyncHistoryAction)
// Host poke answering "a sync record landed" (never declared in the extension's
// package.json commands — see src/swarm/CLAUDE.md).
registerAction2(WorkbenchPerforceSyncHistoryRecordedAction)

// Source Control
registerAction2(SwitchScmRepoAction)
// SCM resource rows: the hover strip and the right-click menu share these.
registerAction2(ScmOpenFileAction)
registerAction2(ScmOpenPreviewAction)

// Swarm Reviews
registerAction2(OpenSwarmReviewsAction)
registerAction2(OpenSwarmReviewAction)
registerAction2(OpenSwarmReviewByIdAction)
registerAction2(WorkbenchOpenSwarmReviewAction)
registerAction2(WorkbenchOpenSwarmReviewsAction)
registerAction2(WorkbenchSwarmPollTickAction)
registerAction2(RefreshSwarmReviewsAction)
registerAction2(FocusSwarmChangesAction)
registerAction2(JumpToSwarmChangesAction)

// Git Blame
registerAction2(ToggleBlameEditorDecorationAction)
registerAction2(ToggleBlameStatusBarItemAction)

// Developer
registerAction2(ShowStartupPerformanceAction)
registerAction2(ShowInteractionPerformanceAction)
registerAction2(ToggleKeybindingsTroubleshootingAction)
registerAction2(OpenProcessExplorerAction)
registerAction2(KillProcessAction)
registerAction2(ForceKillProcessAction)
registerAction2(CopyProcessAction)
registerAction2(CopyAllProcessesAction)

// Markdown
registerAction2(OpenMarkdownPreviewAction)
registerAction2(OpenMarkdownPreviewToSideAction)
registerAction2(OpenMarkdownSourceAction)
registerAction2(MarkdownPreviewFindAction)
registerAction2(MarkdownPreviewFindNextAction)
registerAction2(MarkdownPreviewFindPreviousAction)
registerAction2(MarkdownPreviewFindCloseAction)
registerAction2(MarkdownPreviewLinkHintsAction)
registerAction2(MarkdownPreviewLinkHintsToSideAction)
registerAction2(MarkdownPreviewLinkHintsToNewWindowAction)
registerAction2(MarkdownPreviewHelpAction)
registerAction2(OpenHtmlPreviewAction)
registerAction2(OpenHtmlPreviewToSideAction)
registerAction2(OpenHtmlSourceAction)
registerAction2(FindMarkdownFileReferencesAction)
registerAction2(FindTypeScriptFileReferencesAction)

registerAction2(ShowJsonSchemaAction)

// Diff (internal, invoked by the extension host)
registerAction2(OpenDiffAction)
registerAction2(OpenPendingDiffAction)
registerAction2(ClosePendingDiffAction)
registerAction2(OpenTextSnapshotAction)
registerAction2(OpenWebviewDiffAction)
registerAction2(ShowCommitChangesAction)
registerAction2(FocusCommitChangesAction)
registerAction2(OpenDiffSourceFileAction)
registerAction2(GoToNextDifferenceAction)
registerAction2(GoToPreviousDifferenceAction)

// Editor — dirty-diff navigation (next/previous change vs git HEAD)
registerAction2(OpenChangesAction)
registerAction2(GoToNextChangeAction)
registerAction2(GoToPreviousChangeAction)
registerAction2(ShowChangeAtCursorAction)
registerAction2(CloseDirtyDiffPeekAction)
registerAction2(GoToNextMergeConflictAction)
registerAction2(GoToPreviousMergeConflictAction)
registerAction2(OpenMergeEditorAction)
registerAction2(CompleteMergeAction)

registerAction2(OpenChangesReviewAction)
registerAction2(OpenScmGroupReviewAction)
registerAction2(ChangesReviewPreviousChangeAction)
registerAction2(ChangesReviewNextChangeAction)
registerAction2(GetActiveEditorFileAction)
registerAction2(OpenFileFromExtensionAction)
registerAction2(OpenFileAtAction)
registerAction2(OpenFolderFromExtensionAction)
registerAction2(OpenFolderInNewWindowFromExtensionAction)
registerAction2(GetConfigurationAction)
registerAction2(UpdateConfigurationAction)
registerAction2(SetContextAction)
registerAction2(WriteClipboardAction)
registerAction2(ShowSystemNotificationAction)
registerAction2(OpenGitGraphFromExtensionAction)
registerAction2(OpenPerforceGraphFromExtensionAction)

// Update
registerAction2(CheckForUpdatesAction)
registerAction2(DownloadUpdateAction)
registerAction2(InstallUpdateAction)
registerAction2(ShowReleaseNotesAction)
registerAction2(ReportIssueAction)
registerAction2(ExportDiagnosticsAction)
// Memory diagnosis (start / stop / open the snapshots folder / reload and start). No
// `icon` on purpose: `registerAction2` spreads `desc.icon` into every menu slot an Action2
// declares, and the menubar menus are asserted to stay icon-free (iconCoverage.test.ts) —
// one icon here would turn on the whole Help menu's icon column.
registerAction2(StartHeapSnapshotDiagnosticsAction)
registerAction2(StopHeapSnapshotDiagnosticsAction)
registerAction2(OpenHeapSnapshotsFolderAction)
registerAction2(ReloadWindowForMemoryDiagnosisAction)

// Bug recording
registerAction2(StartBugRecordingAction)
registerAction2(StopBugRecordingAction)
registerAction2(MarkBugRecordingStepAction)

// Terminal
registerAction2(OpenInTerminalAction)
registerAction2(ToggleTerminalAction)
registerAction2(NewTerminalAction)
registerAction2(SplitTerminalAction)
registerAction2(OpenTerminalInEditorAction)
registerAction2(FocusTerminalPanelAction)

// Agents
registerAction2(NewAgentSessionAction)
registerAction2(NewAgentSessionInCurrentEditorAction)
registerAction2(NewAgentSessionInFolderAction)
registerAction2(NewAgentSessionWithScopeAction)
registerAction2(CancelAgentTurnAction)
registerAction2(OpenAgentViewAction)
registerAction2(FocusAgentInputAction)
registerAction2(FocusAgentTimelineAction)
registerAction2(ToggleAgentFocusAction)
registerAction2(SelectAgentAction)
registerAction2(OpenAcpMcpSettingsAction)
registerAction2(OpenAgentSettingsAction)
registerAction2(OpenCodexConfigAction)
registerAction2(OpenClaudeConfigAction)
registerAction2(SelectAgentModelAction)
registerAction2(SelectAgentModeAction)
registerAction2(SelectAgentThoughtLevelAction)
registerAction2(ActivateAgentConfigEntryAction)
registerAction2(ConfigureAiFixAction)
registerAction2(ConfigureSideTaskModelAction)
registerAction2(ResumeAgentSessionAction)
registerAction2(ClearAgentSessionHistoryAction)
registerAction2(RefreshAgentSessionsAction)
registerAction2(RenameAgentSessionAction)
registerAction2(AutoRenameAgentSessionAction)
registerAction2(RevealAgentSessionInOSAction)
registerAction2(CopyAgentSessionPathAction)
registerAction2(ArchiveAgentSessionAction)
registerAction2(UnarchiveAgentSessionAction)
registerAction2(PinAgentSessionAction)
registerAction2(UnpinAgentSessionAction)
registerAction2(DeleteAgentSessionAction)
registerAction2(RewindAgentSessionAction)
registerAction2(ForkAgentSessionAction)
// Side-task commands — create one from the active session, then keyboard access
// to the parent chat's "Side Tasks (N)" popover and a side task's "Parent
// Session" chip. No default keybindings (bind them in the Keyboard Shortcuts
// editor); the navigation pair is a silent no-op when the target session has
// nothing to navigate to.
registerAction2(NewSideTaskAction)
registerAction2(OpenSideTaskAction)
registerAction2(GoToParentSessionAction)
registerAction2(FocusNextAcpTimelineItemAction)
registerAction2(FocusPreviousAcpTimelineItemAction)
registerAction2(FocusNextSubagentCardAction)
registerAction2(FocusPreviousSubagentCardAction)
registerAction2(FocusTopAcpTimelineAction)
registerAction2(FocusBottomAcpTimelineAction)
registerAction2(FocusDeeperAcpTimelineItemAction)
registerAction2(FocusOuterAcpTimelineItemAction)
registerAction2(JumpToAcpPlanAction)
registerAction2(ShowAcpSessionChangesAction)
registerAction2(FocusSessionChangesAction)
registerAction2(ScrollAcpTimelineUpAction)
registerAction2(ScrollAcpTimelineDownAction)
registerAction2(ScrollAcpTimelinePageUpAction)
registerAction2(ScrollAcpTimelinePageDownAction)
registerAction2(ScrollAcpTimelineToTopAction)
registerAction2(ScrollAcpTimelineToBottomAction)
registerAction2(ToggleAcpTimelineItemCollapseAction)
registerAction2(ToggleAcpTimelineCardSubtreeAction)
registerAction2(CycleAcpTimelineCollapseAction)
registerAction2(SwitchSessionAction)
registerAction2(SwitchSessionReverseAction)
registerAction2(CopyFocusedAcpMessageAction)
registerAction2(CopySelectedTextAction)
registerAction2(CopyAcpImageAction)
registerAction2(CopyAcpResourcePathAction)
registerAction2(CopyAcpContextTextAction)
registerAction2(CopyAcpReferenceAction)
registerAction2(CopyAcpMessageAsImageAction)
registerAction2(CopyAcpSubAgentTranscriptAction)
registerAction2(OpenMcpDebuggerAction)
registerAction2(OpenAcpToolCallPreviewAction)
registerAction2(OpenAcpToolCallFileAction)
registerAction2(OpenAcpToolCallPreviewToSideAction)
registerAction2(OpenAcpToolCallFileToSideAction)
// Prompt suggestion popover — its `escape` / `enter` / `tab` / `ctrl+j` /
// `ctrl+n` / `ctrl+p` bindings carry an explicit higher weight so they win over
// global shortcuts whenever `acpPromptPopupVisible` is set, regardless of order.
registerAction2(SelectNextAcpPromptSuggestionAction)
registerAction2(SelectPreviousAcpPromptSuggestionAction)
registerAction2(AcceptAcpPromptSuggestionAction)
registerAction2(HideAcpPromptSuggestionAction)
// Image undo/redo: Ctrl+Z / Ctrl+Y claim the key only while the focused prompt
// has an image entry consumable at the current text version, so Monaco's own
// undo/redo keeps the keys for plain text.
registerAction2(UndoPromptImageAction)
registerAction2(RedoPromptImageAction)
// In-session find — its `f3` / `shift+f3` / `escape` bindings carry an explicit
// higher weight so they win over global shortcuts whenever `acpChatFindVisible`
// is set (`ctrl+f` to open gates on ACP_NAV_WHEN).
registerAction2(ChatFindAction)
registerAction2(ChatFindNextAction)
registerAction2(ChatFindPreviousAction)
registerAction2(ChatFindCloseAction)
// Single-card Vim — the timeline `list` surface's per-surface keymap routes
// `n` / `s` / `v` / `V` here; Quote Selection to Input is the context-menu tail.
registerAction2(AgentCardVimNormalAction)
registerAction2(AgentCardVimJumpAction)
registerAction2(AgentCardVimVisualAction)
registerAction2(AgentCardVimVisualLineAction)
registerAction2(QuoteSelectionToInputAction)
// Session numbered bookmarks (0-9). The digit keybindings gate on ACP_NAV_WHEN
// and carry an explicit higher weight, so Ctrl+0..9 only bind while a session
// editor is focused (global Ctrl+0 = Reset Zoom stays intact elsewhere).
for (const action of ToggleSessionBookmarkActions) registerAction2(action)
for (const action of JumpToSessionBookmarkActions) registerAction2(action)
registerAction2(ListSessionBookmarksAction)
registerAction2(ClearSessionBookmarksAction)
for (const action of agentContextActions) registerAction2(action)

// Outline — navigation commands with NO default keybinding. While the tree is
// focused Ctrl+J/K/H/L are claimed by ctrlNavigationRegistry at window capture;
// these commands stay registered so users can bind outline.navigate.* themselves.
registerAction2(OutlineNavigateUpAction)
registerAction2(OutlineNavigateDownAction)
registerAction2(OutlineNavigateLeftAction)
registerAction2(OutlineNavigateRightAction)

// Breadcrumbs — focus/navigate/open the editor breadcrumb bar. Scoped bindings
// carry an explicit higher weight so they beat the global arrows/Escape while
// `breadcrumbsActive` holds, regardless of registration order.
registerAction2(BreadcrumbsFocusAndSelectAction)
registerAction2(BreadcrumbsFocusAction)
registerAction2(BreadcrumbsFocusNextAction)
registerAction2(BreadcrumbsFocusPreviousAction)
registerAction2(BreadcrumbsSelectFocusedAction)
registerAction2(BreadcrumbsRevealFocusedAction)
registerAction2(BreadcrumbsSelectEditorAction)
registerAction2(BreadcrumbsToggleAction)

// Explorer undo/redo — Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z carry an explicit higher
// weight so they beat Monaco's global undo/redo whenever the Explorer tree is
// focused (and explorer.enableUndo is on), regardless of registration order.
registerAction2(UndoExplorerFileOperationAction)
registerAction2(RedoExplorerFileOperationAction)

// Focus folders — Explorer context-menu commands plus the palette-visible exit
registerAction2(FocusOnFolderAction)
registerAction2(AddFolderToFocusAction)
registerAction2(RemoveFolderFromFocusAction)
registerAction2(ClearFocusScopeAction)
registerAction2(AddFoldersToFocusAction)
registerAction2(ManageFocusScopeAction)
registerAction2(InstallExtensionFromVsixAction)
registerAction2(UninstallExtensionAction)
registerAction2(ShowExtensionsAction)
registerAction2(CheckForExtensionUpdatesAction)
registerAction2(UpdateAllExtensionsAction)
registerAction2(RestartExtensionHostAction)
registerAction2(EnableExtensionGloballyAction)
registerAction2(DisableExtensionGloballyAction)
registerAction2(EnableExtensionForWorkspaceAction)
registerAction2(DisableExtensionForWorkspaceAction)

// Workspace Trust
registerAction2(GrantWorkspaceTrustAction)
registerAction2(RevokeWorkspaceTrustAction)
registerAction2(ManageWorkspaceTrustAction)

// Remote-SSH
registerAction2(ConnectToHostAction)
registerAction2(ConnectToWslAction)
registerAction2(OpenFolderOnHostAction)
registerAction2(CloseConnectionAction)
registerAction2(RetryConnectionAction)
registerAction2(ResumeConnectionAction)
registerAction2(StopRemoteServerAction)
registerAction2(RemoveManualHostAction)

// Agent triggers — the scheduler lives in main; these commands are its palette UI.
registerAction2(OpenTriggerManagerAction)
registerAction2(ListTriggersAction)
registerAction2(RunTriggerNowAction)
registerAction2(RerunRunAction)
registerAction2(PauseTriggerAction)
registerAction2(ResumeTriggerAction)
registerAction2(PauseAllTriggersAction)
registerAction2(ResumeAllTriggersAction)
registerAction2(OpenTriggersConfigAction)
registerAction2(ShowTriggersLogAction)
registerAction2(ConfirmTriggerActivationAction)
registerAction2(RemoveTriggerWorkspaceAction)
registerAction2(ViewTriggerReportAction)
