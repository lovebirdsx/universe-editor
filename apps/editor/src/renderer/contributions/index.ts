/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Built-in workbench contributions. Importing this module registers every
 *  contribution with `ContributionsRegistry`; `ContributionService` then
 *  instantiates them as the lifecycle phase advances.
 *
 *  Registrations are split by lifecycle phase into ./registration/* so each
 *  phase's contributions are easy to locate and reason about. Importing each
 *  file runs its side-effect registrations.
 *--------------------------------------------------------------------------------------------*/

// Side-effect: registers all built-in Action2's with the global registries.
import '../actions/index.js'

// Side-effect: phase-grouped contribution registrations.
import './registration/blockStartup.js'
import './registration/blockRestore.js'
import './registration/afterRestore.js'
import './registration/eventually.js'

// Re-exported for tests and other modules that construct contributions directly.
export { BuiltInEditorProvidersContribution } from './BuiltInEditorProvidersContribution.js'
export { BuiltInViewContainersContribution } from './BuiltInViewContainersContribution.js'
export { BuiltInViewsContribution } from './BuiltInViewsContribution.js'
export { ExtensionTreeViewsContribution } from './ExtensionTreeViewsContribution.js'
export { TrustedViewsContribution } from './TrustedViewsContribution.js'
export { SwarmViewContribution } from './SwarmViewContribution.js'
export { SwarmConfigurationContribution } from './SwarmConfigurationContribution.js'
export { SwarmReviewNotificationContribution } from './SwarmReviewNotificationContribution.js'
export { BuiltInEditorBindingsContribution } from './BuiltInEditorBindingsContribution.js'
export { ContextKeyContribution } from './ContextKeyContribution.js'
export { ExplorerClipboardContextContribution } from './ExplorerClipboardContextContribution.js'
export { ExplorerSelectionContextContribution } from './ExplorerSelectionContextContribution.js'
export { CompareContextContribution } from './CompareContextContribution.js'
export { ExplorerMenuContribution } from './ExplorerMenuContribution.js'
export { EditorContextMenuContribution } from './EditorContextMenuContribution.js'
export { EditorWindowConfigurationContribution } from './EditorWindowConfigurationContribution.js'
export { RemoteExplorerMenuContribution } from './RemoteExplorerMenuContribution.js'
export { SettingsContribution } from './SettingsContribution.js'
export { FileEditorStatusContribution } from './FileEditorStatusContribution.js'
export { FocusScopeStatusContribution } from './FocusScopeStatusContribution.js'
export { ExternalChangeWatcher } from './ExternalChangeWatcher.js'
export { SearchResultsFileWatchContribution } from './SearchResultsFileWatchContribution.js'
export { WorkspaceRecentMenuContribution } from './WorkspaceRecentMenuContribution.js'
export { WorkspaceRestoreContribution } from './WorkspaceRestoreContribution.js'
export { WorkspaceFocusRestoreContribution } from './WorkspaceFocusRestoreContribution.js'
export { WorkspaceExplorerRevealContribution } from './WorkspaceExplorerRevealContribution.js'
export { ExplorerAutoRevealContribution } from './ExplorerAutoRevealContribution.js'
export { ExplorerSessionChangesContribution } from './ExplorerSessionChangesContribution.js'
export { RecentFilesContribution } from './RecentFilesContribution.js'
export { JsonSchemaBridgeContribution } from './JsonSchemaBridgeContribution.js'
export { ThemesContribution } from './ThemesContribution.js'
export { WorkbenchFontContribution } from './WorkbenchFontContribution.js'
export { NotificationStatusContribution } from './NotificationStatusContribution.js'
export { WorkspaceTrustContribution } from './WorkspaceTrustContribution.js'
export { MarkdownConfigurationContribution } from './MarkdownConfigurationContribution.js'
export { HtmlConfigurationContribution } from './HtmlConfigurationContribution.js'
export { MarkdownPasteContribution } from './MarkdownPasteContribution.js'
export { LargeFileOptimizationsContribution } from './LargeFileOptimizationsContribution.js'
export { StartupTimingLogContribution } from './StartupTimingLogContribution.js'
export { WorkspaceFileListingContribution } from './WorkspaceFileListingContribution.js'
export { RemoteStatusContribution } from './RemoteStatusContribution.js'
export { RemoteReconnectionUxContribution } from './RemoteReconnectionUxContribution.js'
export { RemoteRecentFolderPrunerContribution } from './RemoteRecentFolderPrunerContribution.js'
export { BugRecordingContribution } from './bugRecordingContribution.js'
export { BugRecordingOrphanContribution } from './BugRecordingOrphanContribution.js'
export { HeapSnapshotNotificationContribution } from './HeapSnapshotNotificationContribution.js'
export { MemoryReminderContribution } from './MemoryReminderContribution.js'
