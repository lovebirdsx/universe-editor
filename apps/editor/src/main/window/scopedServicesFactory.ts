/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Two-layer service model (aligned with VSCode):
 *  - ApplicationServices: true singletons that must not be duplicated across windows
 *    (they share a single state.json; concurrent writes would corrupt it).
 *  - WindowScopedServices: one instance per BrowserWindow.
 *--------------------------------------------------------------------------------------------*/

import type {
  IFileService,
  IFileSearchService,
  IFileWatcherService,
  IStorageService,
  IUserDataFilesService,
  IWorkspaceServiceWire,
} from '@universe-editor/platform'
import type {
  ILogChannelService,
  ILogFilesService,
  IPerformanceMarksService,
  IPingService,
  IDisposableLeakService,
  IIssueReporterService,
  IExchangeRateService,
} from '../../shared/ipc/services.js'
import type { ITextSearchMainService } from '@universe-editor/platform'
import type { UpdateMainService } from '../services/update/updateMainService.js'
import type { IReleaseNotesService } from '../../shared/ipc/releaseNotesService.js'
import type { IDocsService } from '../../shared/ipc/docsService.js'
import type { AcpHostMainService } from '../services/acpHost/acpHostMainService.js'
import type { AcpTerminalMainService } from '../services/acpTerminal/acpTerminalMainService.js'
import type { McpClientMainService } from '../services/mcpClient/mcpClientMainService.js'
import type { ExtensionHostMainService } from '../services/extensionHost/extensionHostMainService.js'
import type { IExtensionManagementService } from '../../shared/ipc/extensionManagementService.js'
import type { IExtensionGalleryService } from '../../shared/ipc/extensionGalleryService.js'
import type { ITerminalService } from '../../shared/ipc/terminalService.js'
import type { IClaudeBinaryService } from '../../shared/ipc/claudeBinaryService.js'
import type { IClaudeConfigService } from '../../shared/ipc/claudeConfigService.js'
import type { ICodexBinaryService } from '../../shared/ipc/codexBinaryService.js'
import type { ICodexConfigService } from '../../shared/ipc/codexConfigService.js'
import type { IAiModelMainService } from '../../shared/ipc/aiModelService.js'
import type { IAiDebugService } from '../../shared/ipc/aiDebugService.js'
import type { IRemoteSchemaService } from '../../shared/ipc/remoteSchemaService.js'
import type { IResourceAccessService } from '../../shared/ipc/resourceAccessService.js'
import type { IEnvironmentSnapshotService } from '../../shared/ipc/environmentSnapshotService.js'
import type { ErrorSinkMainService } from '../services/telemetry/errorSinkMainService.js'
import type { DiagnosticsMainService } from '../services/diagnostics/diagnosticsMainService.js'
import type { BugRecordingMainService } from '../services/bugRecording/bugRecordingMainService.js'
import type { IProcessMonitorService } from '../../shared/ipc/processMonitorService.js'
import type { IVimInputMethodService } from '../../shared/ipc/vimInputMethodService.js'
import type { VimInputMethodSharedState } from '../services/vimInputMethod/vimInputMethodMainService.js'
import type { IHostServiceWire } from '@universe-editor/platform'
import type { RecentWorkspacesMainService } from '../services/workspace/recentWorkspacesMainService.js'
import type { SessionSwitcherMainService } from '../services/sessionSwitcher/sessionSwitcherMainService.js'
import type { ConfigLocationMainService } from '../services/configLocation/configLocationMainService.js'
import type { WatcherProcessClient } from '@universe-editor/node-services'
import type { IRemoteConnectionService } from '../services/remote/remoteConnectionMainService.js'
import type { RemoteStatusMainService } from '../services/remoteStatus/remoteStatusMainService.js'
import type { MobileGatewayMainService } from '../services/mobileGateway/mobileGatewayMainService.js'
import type { TriggerMainService } from '../services/triggers/triggerMainService.js'
import type { IFileClipboardService } from '../../shared/ipc/fileClipboardService.js'
import type { IAuxiliaryWindowsService } from '../../shared/ipc/auxiliaryWindowService.js'
import type { ISessionChangesStoreService } from '../../shared/ipc/sessionChangesStoreService.js'

/** Services shared across all windows. Instantiated once at app startup. */
export interface ApplicationServices {
  readonly ping: IPingService
  readonly fileSystem: IFileService
  readonly fileClipboard: IFileClipboardService
  readonly fileSearch: IFileSearchService
  readonly textSearch: ITextSearchMainService
  readonly recentWorkspaces: RecentWorkspacesMainService
  /** Concrete types below: the createWindowScoped* wrappers need the main-internal start-for-window entry points. */
  readonly acpHost: AcpHostMainService
  /** Also called with stopAllForWindow by WindowMainService when a renderer crashes or its window closes. */
  readonly mcpClient: McpClientMainService
  readonly extensionHost: ExtensionHostMainService
  readonly extensionManagement: IExtensionManagementService
  readonly extensionGallery: IExtensionGalleryService
  readonly acpTerminal: AcpTerminalMainService
  readonly claudeBinary: IClaudeBinaryService
  readonly claudeConfig: IClaudeConfigService
  readonly codexBinary: ICodexBinaryService
  readonly codexConfig: ICodexConfigService
  readonly disposableLeak: IDisposableLeakService
  readonly update: UpdateMainService
  readonly releaseNotes: IReleaseNotesService
  readonly docs: IDocsService
  readonly performance: IPerformanceMarksService
  readonly aiModel: IAiModelMainService
  readonly aiDebug: IAiDebugService
  readonly remoteSchema: IRemoteSchemaService
  readonly exchangeRate: IExchangeRateService
  readonly resourceAccess: IResourceAccessService
  readonly environmentSnapshot: IEnvironmentSnapshotService
  /**
   * Concrete (not interface) type: the IPC bootstrap wraps it per-window via
   * createWindowScopedErrorSink to stamp the authoritative source window.
   */
  readonly errorSink: ErrorSinkMainService
  /**
   * Concrete (not interface) type: the bootstrap feeds it the abnormal-exit
   * report before any window can consume it (setAbnormalExitReport is
   * main-internal, not on the wire contract).
   */
  readonly diagnostics: DiagnosticsMainService
  readonly issueReporter: IIssueReporterService
  readonly processMonitor: IProcessMonitorService
  /**
   * Concrete (not interface) type: the bootstrap calls setWindowProvider on it
   * once WindowMainService exists (screenshots need a live BrowserWindow).
   */
  readonly bugRecorder: BugRecordingMainService
  /**
   * Concrete (not interface) type: WindowMainService calls registerWindow /
   * unregisterWindow on it, which are main-internal and not on the wire contract.
   */
  readonly sessionSwitcher: SessionSwitcherMainService
  /**
   * Concrete type: WindowMainService reads currentDir synchronously to seed each
   * window's UserDataMainService, and subscribes to onDidChangeConfigDir.
   */
  readonly configLocation: ConfigLocationMainService
  /**
   * Concrete type (main-internal, never on the wire): per-window
   * FileWatcherMainService instances register their subscription on this
   * shared utility-process owner.
   */
  readonly watcherProcess: WatcherProcessClient
  /**
   * Main-internal remote connection manager (not exposed over IPC): owns the
   * spawned remote server processes and hands out channels by authority.
   */
  readonly remoteConnection: IRemoteConnectionService
  /** Wire facade over `remoteConnection`, exposing connection state to the renderer. */
  readonly remoteStatus: RemoteStatusMainService
  /**
   * Concrete type: window IPC bootstrap registers each window's reverse bridge
   * with it, and window close unregisters it (M2 uses the bridges).
   */
  readonly mobileGateway: MobileGatewayMainService
  /**
   * Concrete type: the window IPC bootstrap registers each window's reverse run
   * host with it, window close unregisters it, and WindowMainService is injected
   * as the window provider once it exists.
   */
  readonly triggers: TriggerMainService
  /**
   * OS input-method state shared by every window: Windows keeps the input
   * language per UI thread, so per-window copies would fight each other.
   */
  readonly vimInputMethodState: VimInputMethodSharedState
}

/**
 * Services scoped to a single BrowserWindow. Created per-window by
 * WindowMainService. `storage` / `workspace` / `userData` are per-window so
 * opening a folder in one window does not affect others; their GLOBAL state
 * (state.json, recent list) is still shared via the app-singleton backends.
 * `fileWatcher` is per-window too: it watches the window's own workspace root,
 * so a shared singleton would let one window's watch() tear down another's.
 */
export interface WindowScopedServices {
  readonly host: IHostServiceWire
  readonly logChannel: ILogChannelService
  readonly logFiles: ILogFilesService
  readonly storage: IStorageService
  readonly sessionChangesStore: ISessionChangesStoreService
  readonly workspace: IWorkspaceServiceWire
  readonly userData: IUserDataFilesService
  readonly terminal: ITerminalService
  readonly fileWatcher: IFileWatcherService
  readonly auxiliaryWindows: IAuxiliaryWindowsService
  /** Vim Normal/Insert mode input-method switching (Windows; no-op elsewhere). */
  readonly vimInputMethod: IVimInputMethodService
}
