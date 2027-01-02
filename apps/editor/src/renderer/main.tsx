import { StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  ServiceCollection,
  InstantiationService,
  getSingletonServiceDescriptors,
  LifecycleService,
  LifecyclePhase,
  ILifecycleService,
  ICommandService,
  IContextKeyService,
  ContextKeyService,
  IDialogService,
  IEditorResolverService,
  IEditorService,
  IEditorGroupsService,
  IFileService,
  IFileWatcherService,
  IHostService,
  ITextSearchMainService,
  IFocusableRegistry,
  IFocusStackService,
  IStatusBarService,
  IStorageService,
  IThemeService,
  IViewsService,
  IViewDescriptorService,
  IOutputService,
  ILayoutService,
  IWindowsService,
  IIpcService,
  IConfigurationService,
  IAiModelService,
  IUserDataFilesService,
  IWorkspaceService,
  IFocusTrackerService,
  IUriIdentityService,
  UriIdentityService,
  IWorkspaceTrustManagementService,
  WorkspaceTrustManagementService,
  type IWorkspaceServiceWire,
  ConfigurationService,
  ConfigurationRegistry,
  ConfigurationTarget,
  ContributionService,
  IContributionService,
  ILoggerService,
  createNamedLogger,
  INotificationService,
  IUndoRedoService,
  UndoRedoService,
  ITelemetryService,
  Severity,
  ProxyChannel,
  DisposableStore,
  DisposableTracker,
  computeErrorFingerprint,
  localize,
  mark,
  markAsSingleton,
  onUnexpectedError,
  setDisposableTracker,
  setErrorTelemetryHook,
  setUnexpectedErrorHandler,
  normalizePlatform,
  installConsoleInterceptor,
} from '@universe-editor/platform'
import { ServiceChannels } from '../shared/ipc/channelNames.js'
import { PerfMarks } from '../shared/perf/marks.js'
import {
  IDiagnosticsService,
  IDisposableLeakService,
  IErrorSinkService,
  ILogChannelService,
} from '../shared/ipc/services.js'
import { IUpdateService } from '../shared/ipc/updateService.js'
import { ITerminalService } from '../shared/ipc/terminalService.js'
import { IFileClipboardService } from '../shared/ipc/fileClipboardService.js'
import { IMobileGatewayService } from '../shared/ipc/mobileGatewayService.js'
import { ITriggerMainService } from '../shared/ipc/triggerService.js'
import { IExtensionManagementService } from '../shared/ipc/extensionManagementService.js'
import { IExtensionGalleryService } from '../shared/ipc/extensionGalleryService.js'
import { type IAiModelMainService } from '../shared/ipc/aiModelService.js'
import { IAiDebugService } from '../shared/ipc/aiDebugService.js'
import { IAuxiliaryWindowsService } from '../shared/ipc/auxiliaryWindowService.js'
import type { IBugRecorderService } from '../shared/ipc/bugRecorderService.js'
import { ITimerService } from './services/performance/TimerService.js'
import {
  IInteractionPerfService,
  InteractionPerfService,
} from './services/performance/InteractionPerfService.js'
import { IRemoteSchemaService } from '../shared/ipc/remoteSchemaService.js'
import { IRemoteStatusService } from '../shared/ipc/remoteStatusService.js'
import { IClaudeConfigService } from '../shared/ipc/claudeConfigService.js'
import { IDocsService } from '../shared/ipc/docsService.js'
import { AiModelClientService } from './services/ai/aiModelClientService.js'
import { IAiRateMirror } from './services/ai/aiRateMirror.js'
import { initializeRendererNls } from '../shared/i18n/bootstrap.js'
import { DISPOSABLE_LEAK_REPORT_KEY, E2E_PROBE_ENABLED_KEY } from '../shared/e2e/contract.js'
import { bindIpcFrameLog, createRendererIpcService } from './ipc/bootstrap.js'
import {
  IMemoryPressureService,
  MemoryPressureService,
} from './services/memory/memoryPressureService.js'
import { sampleDomGauges } from './services/memory/domHeapGauges.js'
import { readCodeHtmlBytes } from './services/memory/heapFlowCounters.js'
import { RENDERER_INCARNATION } from './services/memory/rendererIncarnation.js'
import { createRendererHeapReporter } from './services/memory/rendererHeapReporter.js'
import { sharedResidentBudget } from './services/acp/session/acpResidentBudget.js'
import { markdownParseCacheStats } from './services/acp/markdownParseCache.js'
import { ISessionChangeTrackerService } from './services/acp/session/sessionChangeTracker.js'
import {
  DocumentSyncStats,
  measureDocumentSyncPayload,
} from './services/extensions/documentSyncStats.js'
import { registerProxyChannelServices } from './ipc/registerProxyServices.js'
import { installRendererErrorHandlers, isBenignError } from './errors.js'
import {
  ERROR_COLLECTION_ENABLED_KEY,
  TelemetryClientService,
} from './services/telemetry/telemetryClientService.js'
import { RendererLoggerService } from './services/log/rendererLoggerService.js'
import { CommandService } from './services/command/CommandService.js'
import { BugRecorderClient, IBugRecorderClient } from './services/bugRecording/bugRecorderClient.js'
import { EditorService } from './services/editor/EditorService.js'
import { EditorGroupsService } from './services/editor/EditorGroupsService.js'
import {
  EditorViewTargetService,
  IEditorViewTargetService,
} from './services/editor/EditorViewTargetService.js'
import {
  IWorkbenchWindowService,
  WorkbenchWindowService,
} from './services/windows/workbenchWindowService.js'
import { IWindowFocusService, WindowFocusService } from './services/windows/windowFocusService.js'
import {
  AuxiliaryEditorWindowService,
  IAuxiliaryEditorWindowService,
} from './services/windows/auxiliaryEditorWindowService.js'
import { ViewsService } from './services/views/ViewsService.js'
import { ViewDescriptorService } from './services/views/ViewDescriptorService.js'
import { OutputService } from './services/output/OutputService.js'
import { IOutputModelService, OutputModelService } from './services/output/OutputModelService.js'
import { revealOutputPanel } from './services/output/revealOutputPanel.js'
import { IUserKeybindingsService } from './services/keybindings/UserKeybindingsService.js'
import { IUserSettingsSyncService } from './services/configuration/UserSettingsSync.js'
import {
  IKeyboardDebugService,
  KeyboardDebugService,
} from './services/keybinding/keyboardDebugService.js'
import { IVimModeService, VimModeService } from './services/vim/vimModeService.js'
import { LayoutService } from './services/layout/LayoutService.js'
import { WorkbenchThemeService } from './services/themes/workbenchThemeService.js'
import { ITextMateService, TextMateService } from './services/textmate/textMateService.js'
import { RendererDialogService } from './services/dialog/RendererDialogService.js'
import { NotificationService } from './services/notification/NotificationService.js'
import { RendererFocusTrackerService } from './services/focus/RendererFocusTrackerService.js'
import { FocusableRegistry } from './services/focus/FocusableRegistry.js'
import {
  IViewContainerMemoryService,
  ViewContainerMemoryService,
} from './services/focus/ViewContainerMemoryService.js'
import { FocusStackService } from './services/focus/FocusStackService.js'
import {
  IViewPaneResizeRegistry,
  ViewPaneResizeRegistry,
} from './services/views/viewPaneResizeRegistry.js'
import { RendererWorkspaceService } from './services/workspace/RendererWorkspaceService.js'
import {
  ExplorerTreeService,
  IExplorerTreeService,
} from './services/explorer/ExplorerTreeService.js'
import {
  ExplorerFileOperationService,
  IExplorerFileOperationService,
} from './services/explorer/ExplorerFileOperationService.js'
import {
  IRemoteConnectIntentService,
  RemoteConnectIntentService,
} from './services/remote/RemoteConnectIntentService.js'
import {
  IRemoteExplorerService,
  RemoteExplorerService,
} from './services/remote/RemoteExplorerService.js'
import { MonacoLoader, setMonacoLoaderLogger } from './workbench/editor/monaco/MonacoLoader.js'
import { restoreWorkbenchFocus } from './services/focus/workbenchFocusRestorer.js'
import {
  IRecentFilesService,
  RecentFilesService,
} from './services/recentFiles/recentFilesService.js'
import {
  IRecentTargetsService,
  RecentTargetsService,
} from './services/editor/RecentTargetsService.js'
import {
  IClosedEditorsService,
  ClosedEditorsService,
} from './services/editor/ClosedEditorsService.js'
import { EditorResolverService } from './services/editor/EditorResolverService.js'
import { initDocRegistry } from './services/editor/docRegistry.js'
import { ILanguageFeaturesService } from './services/languageFeatures/LanguageFeaturesService.js'
import {
  IInlineCompletionService,
  InlineCompletionService,
} from './services/ai/InlineCompletionService.js'
import { IOutlineService, OutlineService } from './services/languageFeatures/OutlineService.js'
import {
  BreadcrumbsService,
  IBreadcrumbsService,
} from './services/breadcrumbs/BreadcrumbsService.js'
import { AcpPathPolicy, IAcpPathPolicy } from './services/acp/acpPathPolicy.js'
import { AcpClientService, IAcpClientService } from './services/acp/acpClientService.js'
import { AcpSessionService, IAcpSessionService } from './services/acp/session/acpSessionService.js'
import { IAcpSessionHistoryService } from './services/acp/session/acpSessionHistory.js'
// Side-effect import: registers IAcpSideTaskIndexService for the same snapshot.
import './services/acp/session/acpSideTaskIndex.js'
import {
  IMcpServerEnablementService,
  McpServerEnablementService,
} from './services/acp/mcpServerEnablementService.js'
import {
  AgentMcpConfigService,
  IAgentMcpConfigService,
} from './services/acp/agentMcpConfigService.js'
import { IMcpDebugService, McpDebugService } from './services/acp/mcp/mcpDebugService.js'
import {
  AcpPromptHistoryService,
  IAcpPromptHistoryService,
} from './services/acp/session/acpPromptHistoryService.js'
import {
  AcpSlashCommandUsageService,
  IAcpSlashCommandUsageService,
} from './services/acp/session/acpSlashCommandUsageService.js'
// Side-effect import: registers IAcpSessionFilterService before the
// getSingletonServiceDescriptors() snapshot below picks it up.
import './services/acp/session/acpSessionFilterService.js'
// Side-effect import: registers IQuickAccessController for the same snapshot.
import './services/quickInput/QuickAccessController.js'
// Side-effect import: registers IOpenerService for the same snapshot.
import './services/opener/OpenerService.js'
// Side-effect import: registers IFocusScopeService for the same snapshot.
import './services/focus/FocusScopeService.js'
import {
  AcpChatWidgetService,
  IAcpChatWidgetService,
} from './services/acp/session/acpChatWidgetService.js'
import {
  ExtensionHostClientService,
  IExtensionHostClientService,
} from './services/extensions/ExtensionHostClientService.js'
import {
  ExtensionMcpServersService,
  IExtensionMcpServersService,
} from './services/extensions/extensionMcpServersService.js'
import {
  ExtensionEnablementService,
  IExtensionEnablementService,
} from './services/extensions/ExtensionEnablementService.js'
import {
  ExtensionsWorkbenchService,
  IExtensionsWorkbenchService,
} from './services/extensionsWorkbench/ExtensionsWorkbenchService.js'
import {
  ExtensionsUpdateService,
  IExtensionsUpdateService,
} from './services/extensionsUpdates/ExtensionsUpdateService.js'
import { IScmService, ScmService } from './services/extensions/ScmService.js'
import { IWebviewService, WebviewService } from './services/extensions/WebviewService.js'
import { ITimelineService, TimelineService } from './services/timeline/TimelineService.js'
import { ITreeViewsService, TreeViewsService } from './services/extensions/TreeViewsService.js'
import {
  ITrustedViewService,
  TrustedViewService,
} from './services/trustedViews/TrustedViewService.js'
import {
  IChatContextService,
  ChatContextService,
} from './services/extensions/ChatContextService.js'
import { IScmBehindHintService, ScmBehindHintService } from './services/scm/ScmBehindHintService.js'
import {
  IScmDecorationsService,
  ScmDecorationsService,
} from './services/scm/ScmDecorationsService.js'
import {
  IScmIgnoredResourcesService,
  ScmIgnoredResourcesService,
} from './services/scm/ScmIgnoredResourcesService.js'
import {
  IScmWorkingTreeHintService,
  ScmWorkingTreeHintService,
} from './services/scm/ScmWorkingTreeHintService.js'
import {
  IDirtyDiffNavigationService,
  DirtyDiffNavigationService,
} from './services/scm/DirtyDiffNavigationService.js'
import {
  IRendererDisposableLeakService,
  RendererDisposableLeakService,
} from './services/disposableLeak/DisposableLeakService.js'
import { RendererLifecycleService } from './services/lifecycle/RendererLifecycleService.js'
import { RendererSessionsService } from './services/sessionSwitcher/RendererSessionsService.js'
import { MobileBridgeService } from './services/mobileGateway/MobileBridgeService.js'
import { TriggerRunHost } from './services/triggers/TriggerRunHost.js'
import {
  ISessionDeliveryService,
  SessionDeliveryService,
} from './services/delivery/sessionDeliveryService.js'
import {
  ISessionBranchPushService,
  SessionBranchPushService,
} from './services/delivery/sessionBranchPushService.js'
import { ITerminalManagerService } from './services/terminal/TerminalManagerService.js'
import { ITerminalXtermService } from './services/terminal/TerminalXtermService.js'
import {
  ISubscriptionUsageService,
  SubscriptionUsageService,
} from './services/usage/SubscriptionUsageService.js'
import { copyText, setClipboardHost, TooltipProvider } from '@universe-editor/workbench-ui'
import { resolveShortcut } from './workbench/titlebar/keybindingFormat.js'
import '@universe-editor/workbench-ui/tokens.css'
import '@vscode/codicons/dist/codicon.css'
import './workbench.css'
import './services/index.js'
import { installE2EProbeIfEnabled } from './e2e/probe.js'

// Install global error handlers before any async work.
setUnexpectedErrorHandler((e) => console.error('[renderer] unexpected error:', e))
installRendererErrorHandlers()

/**
 * Text held by live Monaco models, reported as an upper bound in bytes (two per code
 * unit). One of the crash packages died inside a model edit — `ModelRawLineChanged ←
 * applyEdits` — so the text in models is a first-class suspect, and over-reporting a
 * suspect is the safer error. `peek()` so that taking a heap sample never forces monaco
 * to load.
 */
function measureMonacoModels(): { bytes: number; count: number } | undefined {
  const models = MonacoLoader.peek()?.editor.getModels()
  if (!models || models.length === 0) return undefined
  let bytes = 0
  for (const model of models) bytes += model.getValueLength() * 2
  return { bytes, count: models.length }
}

/**
 * Colorized HTML held by mounted code blocks — the largest V8-resident string a
 * streaming message keeps, and the shape that dominated the 2026-09-12 package.
 */
function measureCodeHtml(): { bytes: number } | undefined {
  const bytes = readCodeHtmlBytes()
  return bytes > 0 ? { bytes } : undefined
}

/**
 * ASTs held for settled messages. Source text only (UTF-16, the same scale as the monaco
 * holder), so this is a floor for what the cache really keeps; the trend against the
 * heap is what it is read for.
 */
function measureMarkdownParseCache(): { bytes: number; count: number } | undefined {
  const { entries, bytes } = markdownParseCacheStats()
  return entries > 0 ? { bytes, count: entries } : undefined
}

async function bootstrapWorkbench(): Promise<void> {
  mark(PerfMarks.rendererWillStartBootstrap)
  const isE2E = typeof window !== 'undefined' && window[E2E_PROBE_ENABLED_KEY] === true

  // Hoisted so the dev/E2E leak-check beforeunload listener can unmount React
  // before snapshotting — without that, useEffect cleanups (e.g. event
  // subscriptions in FileEditor) haven't run yet and show up as false leaks.
  let reactRoot: Root | null = null

  // DEV or E2E: install the Disposable tracker. The beforeunload handler is
  // registered later (after the IPC + leak proxy are up) so it can persist the
  // report to main for the next session.
  const tracker = import.meta.env.DEV || isE2E ? new DisposableTracker() : null
  if (tracker) {
    setDisposableTracker(tracker)
  }

  // Singleton root store: all explicitly-created root services are added here so the
  // DisposableTracker does not report them as leaks on page unload (e.g. Restart Editor).
  const workbenchStore = markAsSingleton(new DisposableStore())

  const services = new ServiceCollection()

  // Telemetry: errors are folded (same-stack dedup + count) and shipped to the
  // main-side error sink (errors.jsonl). The sink binds once IPC is up below.
  const telemetry = workbenchStore.add(new TelemetryClientService())
  services.set(ITelemetryService, telemetry)
  setErrorTelemetryHook((name, data) => telemetry.publicLogError(name, data))

  // Platform services
  const lifecycle = workbenchStore.add(new LifecycleService())
  services.set(ILifecycleService, lifecycle)

  // ContextKey service is consumed by menus, keybindings, and Action2 preconditions.
  // No dependencies on other services — safe to set this early.
  const contextKeyService = workbenchStore.add(new ContextKeyService())
  services.set(IContextKeyService, contextKeyService)

  // FocusTracker observes document-level focusin/focusout with debounce. Used
  // by FocusStackService + LayoutService.focusPart to settle DOM transitions
  // before re-reading focus. (Context keys derive from the DOM directly — the
  // debounce is exactly what makes the tracker unsuitable for gating keys.)
  const focusTracker = workbenchStore.add(new RendererFocusTrackerService(window.document))
  services.set(IFocusTrackerService, focusTracker)

  // FocusableRegistry: viewId → focusable element getter. Views register via
  // useViewFocusable; LayoutService.focusView consults this to focus the right
  // input/tree after the host part mounts.
  const focusableRegistry = workbenchStore.add(new FocusableRegistry())
  services.set(IFocusableRegistry, focusableRegistry)

  // ViewPaneResizeRegistry: viewId → pane resizer, published by the stacked view
  // containers via useViewPaneResize. The ctrl+alt+shift+arrow actions resize a
  // focused view's pane through this instead of the part chrome.
  const viewPaneResizeRegistry = workbenchStore.add(new ViewPaneResizeRegistry())
  services.set(IViewPaneResizeRegistry, viewPaneResizeRegistry)

  // ViewContainerMemory: containerId → lastFocusedViewId. Pure storage with no
  // deps; FocusStackService writes to it on focus changes, LayoutService.focusPart
  // reads it to delegate to focusView when re-entering a part.
  const viewContainerMemory = workbenchStore.add(new ViewContainerMemoryService())
  services.set(IViewContainerMemoryService, viewContainerMemory)

  // IPC must be available before any service that proxies main-side channels.
  const ipcService = workbenchStore.add(createRendererIpcService())
  services.set(IIpcService, ipcService)
  mark(PerfMarks.rendererDidCreateIpc)

  // Errors raised before this point stayed in the telemetry buffer; binding the
  // main-side sink flushes them and streams everything from here on.
  telemetry.bindSink(
    ProxyChannel.toService<IErrorSinkService>(ipcService.getChannel(ServiceChannels.ErrorSink)),
  )

  // Bug recording: main owns the state machine, this is the per-window producer.
  // Bound to telemetry so every existing publicLog call site becomes part of the
  // step stream while a recording is active (and costs nothing while it is not).
  const bugRecorder = workbenchStore.add(
    new BugRecorderClient(
      ProxyChannel.toService<IBugRecorderService>(
        ipcService.getChannel(ServiceChannels.BugRecorder),
      ),
    ),
  )
  services.set(IBugRecorderClient, bugRecorder)
  telemetry.bindRecorder(bugRecorder)

  // Reverse channel: the main process invokes this before closing a window /
  // quitting so the renderer can run its lifecycle veto chain (e.g. confirm
  // before interrupting running sessions). The IpcService is full-duplex, so
  // registerChannel works without any extra wiring.
  ipcService.registerChannel(
    ServiceChannels.Lifecycle,
    ProxyChannel.fromService(new RendererLifecycleService(lifecycle)),
  )

  // Disposable leak reporting (dev/E2E only): cross-process service that
  // persists this session's leaks for the next bootstrap to surface. Created
  // here because the beforeunload handler below references it.
  const disposableLeakProxy = ProxyChannel.toService<IDisposableLeakService>(
    ipcService.getChannel(ServiceChannels.DisposableLeak),
  )
  const rendererLeakService = new RendererDisposableLeakService(disposableLeakProxy)
  services.set(IRendererDisposableLeakService, rendererLeakService)

  // Unmount React (so useEffect cleanups run and their subscriptions don't
  // show up as false leaks) then snapshot the tracker. Shared by the
  // beforeunload handler and the E2E teardown probe. Idempotent: clears
  // reactRoot so a second call is a no-op unmount. Returns null when the
  // tracker is absent or nothing leaked.
  const snapshotLeaks = (): { count: number; details: string } | null => {
    reactRoot?.unmount()
    reactRoot = null
    if (!tracker) return null
    const report = tracker.computeLeakingDisposables()
    return report ? { count: report.leaks.length, details: report.details } : null
  }

  if (tracker) {
    window.addEventListener('beforeunload', () => {
      const snap = snapshotLeaks()
      if (snap) {
        if (import.meta.env.DEV) {
          console.warn(`[renderer] ${snap.count} Disposable leak(s) detected:\n${snap.details}`)
        }
        if (isE2E) {
          sessionStorage.setItem(DISPOSABLE_LEAK_REPORT_KEY, JSON.stringify(snap))
        }
        // Fire-and-forget cross-process write. ProxyChannel dispatches the
        // request synchronously via ipcRenderer.send; the main process queues
        // it before the renderer is torn down, even though we cannot await
        // here. Skipped in production (tracker === null).
        void rendererLeakService.reportLeaks({
          count: snap.count,
          details: snap.details,
          capturedAt: Date.now(),
          source: rendererLeakService.readUnloadReason(),
        })
      } else if (isE2E) {
        sessionStorage.removeItem(DISPOSABLE_LEAK_REPORT_KEY)
      }
    })
  }

  // Logger: route renderer logs to the main process for file-based aggregation.
  // The source window is the authoritative BrowserWindow id held by the main
  // receiver; the renderer no longer needs to supply one.
  const logChannelProxy = ProxyChannel.toService<ILogChannelService>(
    ipcService.getChannel(ServiceChannels.Log),
  )
  const loggerService = workbenchStore.add(new RendererLoggerService(logChannelProxy))
  services.set(ILoggerService, loggerService)
  // A named logger rather than the service: what is bound here is a sink for frame
  // alerts, and a file-backed ILogger is what gives them a channel in the Output panel.
  bindIpcFrameLog(loggerService.createLogger({ id: 'ipc', name: 'IPC' }))

  // Renderer heap watermark. Constructed explicitly rather than through the DI
  // descriptor path: it takes test seams as an options bag, and a trailing plain
  // parameter on an injected constructor silently misaligns every service argument
  // after it (see WorkspaceFileListingContribution). Contributions inject it by token.
  services.set(
    IMemoryPressureService,
    workbenchStore.add(
      new MemoryPressureService(loggerService, telemetry, {
        reportSample: createRendererHeapReporter(
          () => services.get(IDiagnosticsService) as IDiagnosticsService,
          [
            { name: 'acp', measure: () => ({ bytes: sharedResidentBudget.totalBytes() }) },
            { name: 'monaco', measure: measureMonacoModels },
            { name: 'codehtml', measure: measureCodeHtml },
            { name: 'mdast', measure: measureMarkdownParseCache },
            // Both sources below resolve their service at sample time: the services
            // are constructed later in this function, and the first sample is 30s
            // away. Without them a repeat of the 2026-09-12 crash is unattributable
            // for the two holders that have no other reading.
            {
              name: 'changes',
              measure: () =>
                instantiation
                  .invokeFunction((accessor) => accessor.get(ISessionChangeTrackerService))
                  .retainedBytes(),
            },
            {
              name: 'output',
              measure: () => {
                const channels = outputService.getChannels()
                if (channels.length === 0) return undefined
                let chars = 0
                for (const channel of channels) chars += channel.retainedChars
                return chars > 0 ? { bytes: chars * 2, count: channels.length } : undefined
              },
            },
            // 文档镜像拼出来还没 ack 的载荷（积压 + 在途）。镜像正文不在这里报：它已由
            // `monaco` holder 记账，重复计会让两边都不可归因。
            { name: 'docSync', measure: measureDocumentSyncPayload },
          ],
          createNamedLogger(loggerService, { id: 'memory', name: 'Memory' }),
          (level) => sampleDomGauges(document, level),
          [
            // Populations, not bytes: the diff between what the holders above account
            // for and the heap itself is only interpretable next to how many of each
            // were alive. Every source resolves lazily (this runs while the ACP
            // services are still being constructed) and returns undefined rather than
            // 0 when it cannot read, so "none live" and "not loaded" stay apart.
            {
              name: 'sessions',
              count: () =>
                instantiation
                  .invokeFunction((accessor) => accessor.get(IAcpSessionService))
                  .sessions.get().length,
            },
            { name: 'budget.holders', count: () => sharedResidentBudget.holderCount() },
            { name: 'pool', count: () => acpClientService.poolSize() },
            // 镜像文档数而不是字节：`docSync` holder 只算瞬时载荷，文档数才能区分「管道闲着」与
            // 「管道压根不在」。
            { name: 'docSync.docs', count: () => DocumentSyncStats.read().openDocs },
          ],
          // This start's identity, so a report that outlives its renderer (a reload
          // between send and receipt) is dropped instead of being read as the new heap.
          RENDERER_INCARNATION,
        ),
      }),
    ),
  )
  window.addEventListener('beforeunload', () => {
    void loggerService.flush()
  })
  // Update the global unexpected-error handler to also send to the file logger.
  const rootLogger = loggerService.createLogger({ id: 'renderer', name: 'Renderer' })
  rootLogger.info('bootstrap start')

  // Route console.* through the log system so ad-hoc console output and
  // third-party library noise reach the Console channel and Output panel
  // without requiring DevTools to be open.
  const consoleLogger = loggerService.createLogger({ id: 'console', name: 'Console' })
  workbenchStore.add(installConsoleInterceptor({ logger: consoleLogger }))

  setMonacoLoaderLogger(loggerService.createLogger({ id: 'monaco', name: 'Monaco' }))
  setUnexpectedErrorHandler((e) => {
    if (isBenignError(e)) return
    const msg = e instanceof Error ? (e.stack ?? e.message) : String(e)
    rootLogger.error(msg)
  })

  // Cross-process services: each is a ProxyChannel-derived proxy bound to a
  // main-side channel. The full table lives in registerProxyServices.ts.
  const platform = normalizePlatform(window.ipc?.platform)
  registerProxyChannelServices(services, ipcService, platform)

  // The agent-trigger scheduler is a main-process singleton (one copy per app,
  // not per window). The palette / list commands and TriggerRunHost talk to it
  // through this proxy; it is registered here so the reverse host below can
  // inject the token while it is being constructed.
  services.set(
    ITriggerMainService,
    ProxyChannel.toService<ITriggerMainService>(ipcService.getChannel(ServiceChannels.Triggers)),
  )

  // 文本剪贴板走主进程：辅助窗口获得焦点时主文档 hasFocus() 为 false，
  // Chromium 会拒绝 navigator.clipboard；主进程 clipboard 无此门槛。
  setClipboardHost(services.get(IHostService) as IHostService)

  // Single source of truth for resource / path comparison. Binds the host
  // platform once so consumers never thread `platform` through or hand-roll
  // case-folding. No dependencies — set early; many services inject it.
  services.set(IUriIdentityService, new UriIdentityService(platform))
  await initializeRendererNls(
    services.get(IUserDataFilesService) as IUserDataFilesService,
    window.navigator.language,
  )
  // Prefetch the two later dynamic-import waves so their network loading and
  // module evaluation overlap the service assembly / IPC awaits below instead
  // of starting only when execution reaches their await. Must stay after NLS
  // init: actions' top-level registerAction2 calls localize() during module
  // evaluation. The awaits further down consume these same promises.
  const contributionsModulePromise = import('./contributions/index.js')
  const workbenchModulesPromise = Promise.all([
    import('./workbench/Workbench.js'),
    import('./workbench/errors/WorkbenchErrorBoundary.js'),
  ])
  const workspaceWire = ProxyChannel.toService<IWorkspaceServiceWire>(
    ipcService.getChannel(ServiceChannels.Workspace),
  )
  const workspaceService = workbenchStore.add(
    new RendererWorkspaceService(
      workspaceWire,
      telemetry,
      loggerService.createLogger({ id: 'workspace', name: 'Workspace' }),
    ),
  )
  services.set(IWorkspaceService, workspaceService)

  // Configuration core. UserSettingsSync (below) bridges the User layer to
  // IStorageService so user settings persist across restarts.
  //
  // Build-time product defaults go in first: they outrank each setting's own
  // schema default but lose to every writable layer, so a packaged build works
  // out of the box while settings.json still wins. Registered on the registry
  // (not written into the Default layer) because extension contributions arrive
  // later and recompute that layer wholesale.
  const productDefaults = window.ipc?.configurationDefaults ?? {}
  if (Object.keys(productDefaults).length > 0) {
    workbenchStore.add(ConfigurationRegistry.registerDefaultOverrides(productDefaults))
  }
  const configurationService = workbenchStore.add(new ConfigurationService())
  services.set(IConfigurationService, configurationService)

  // Error-collection settings gate. Read lazily after the configuration
  // service exists; flipping the setting off drops any pending records.
  const syncErrorCollectionGate = (): void =>
    telemetry.setCollectionEnabled(
      configurationService.getValueForTarget<boolean>(
        ERROR_COLLECTION_ENABLED_KEY,
        ConfigurationTarget.User,
      ) !== false,
    )
  syncErrorCollectionGate()
  workbenchStore.add(
    configurationService.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(ERROR_COLLECTION_ENABLED_KEY)) syncErrorCollectionGate()
    }),
  )

  // AI model facade: wraps the main-process transport proxy and reassembles
  // streams. Provider groups, per-model config and the active model selections
  // all live in aiSettings.json (read/written by main); this facade just proxies.
  // Consumers depend only on IAiModelService.
  const aiModelMainProxy = ProxyChannel.toService<IAiModelMainService>(
    ipcService.getChannel(ServiceChannels.AiModel),
  )
  const aiModelService = workbenchStore.add(
    new AiModelClientService(aiModelMainProxy, workspaceService),
  )
  services.set(IAiModelService, aiModelService)
  services.set(IAiRateMirror, aiModelService)

  // AI debug recorder/replay service (main-side). Backs the AI Debug side panel.
  services.set(
    IAiDebugService,
    ProxyChannel.toService<IAiDebugService>(ipcService.getChannel(ServiceChannels.AiDebug)),
  )

  // Shared Claude config (`~/.claude/settings.json`) read/write — the Agents
  // settings panel binds its controls to this; the built-in agent + local CLI
  // read the same file, so edits are shared.
  services.set(
    IClaudeConfigService,
    ProxyChannel.toService<IClaudeConfigService>(
      ipcService.getChannel(ServiceChannels.ClaudeConfig),
    ),
  )

  // Remote JSON schema downloader (main-side fetch + cache). Used by the JSON
  // schema association sources to resolve http(s) schema urls; trust/enable
  // policy is applied renderer-side before calling it.
  services.set(
    IRemoteSchemaService,
    ProxyChannel.toService<IRemoteSchemaService>(
      ipcService.getChannel(ServiceChannels.RemoteSchema),
    ),
  )

  // Feed all declaratively-registered singletons into the collection. This is
  // the default registration path: a service ships a `registerSingleton(...)`
  // call, gets aggregated by `./services/index.js`, and is resolved lazily here.
  // The `has` guard lets the explicit `services.set(...)` bootstrap exemptions
  // above win — those are services that must be constructed at a precise point
  // in the assembly order (boot-time subscriptions, context-key seeding, polling,
  // or a fixed dependency ordering the kernel's lazy graph can't express).
  for (const [id, descriptor] of getSingletonServiceDescriptors()) {
    if (!services.has(id)) services.set(id, descriptor)
  }

  // Create the DI container (registers itself as IInstantiationService). Added to
  // workbenchStore so the container — and every service it materializes — is
  // disposed on unload (the kernel marks materialized services as singletons).
  const instantiation = workbenchStore.add(new InstantiationService(services))

  // Theme service: created right after the DI container so the CSS snapshot can
  // be restored BEFORE any contribution or React mount — the very first paint
  // already uses the previous session's colors (no flash). ThemesContribution
  // (BlockStartup) drives initialize() once the extension themes land.
  const themeService = workbenchStore.add(instantiation.createInstance(WorkbenchThemeService))
  services.set(IThemeService, themeService)
  themeService.restoreSnapshot()

  // TextMate service: owns the grammar registry fed by extension translation
  // (ExtensionsContribution injects it into the ExtensionPointTranslator).
  const textMateService = workbenchStore.add(instantiation.createInstance(TextMateService))
  services.set(ITextMateService, textMateService)

  // Workspace Trust: the runtime authority for whether extensions may activate
  // in the current folder. Depends on IStorageService (app-scope trusted-folder
  // list) + IWorkspaceService + IUriIdentityService, all registered above.
  const workspaceTrustService = workbenchStore.add(
    instantiation.createInstance(WorkspaceTrustManagementService),
  )
  services.set(IWorkspaceTrustManagementService, workspaceTrustService)

  // Renderer-only service implementations (pure local state, no IPC).
  const editorGroupsService = workbenchStore.add(
    new EditorGroupsService(
      loggerService.createLogger({ id: 'editorGroups', name: 'Editor Groups' }),
    ),
  )
  // Register the main workbench window before any contribution can render:
  // focus derivation, dialog/quick-input targeting and overlays resolve windows
  // through this registry. The main window's editor part is the groups service's
  // main part (it owns the grid rendered by EditorArea).
  const workbenchWindowService = workbenchStore.add(new WorkbenchWindowService())
  workbenchWindowService.registerMainWindow(editorGroupsService.mainPart, document)
  services.set(IWorkbenchWindowService, workbenchWindowService)
  // Cross-window reveal paths call this after activating a group in another
  // window; registered before LayoutService/aux-window services consume it.
  const windowFocusService = new WindowFocusService(
    workbenchWindowService,
    services.get(IWindowsService) as IWindowsService,
    services.get(IAuxiliaryWindowsService) as IAuxiliaryWindowsService,
    loggerService.createLogger({ id: 'windowFocus', name: 'Window Focus' }),
  )
  workbenchStore.add(windowFocusService)
  services.set(IWindowFocusService, windowFocusService)
  const editorService = workbenchStore.add(
    new EditorService(
      editorGroupsService,
      telemetry,
      loggerService.createLogger({ id: 'editor', name: 'Editor' }),
      services.get(IUriIdentityService) as IUriIdentityService,
      configurationService,
      windowFocusService,
    ),
  )
  const outputService = workbenchStore.add(instantiation.createInstance(OutputService))
  const commandService = new CommandService(
    instantiation,
    telemetry,
    loggerService.createLogger({ id: 'command', name: 'Command' }),
    bugRecorder,
  )

  services.set(ICommandService, commandService)
  services.set(IEditorGroupsService, editorGroupsService)
  services.set(IEditorService, editorService)
  // Information views (Outline/Timeline/Explorer/@) follow the last-used editor
  // surface, not the focused window. Registered right after the groups service
  // so scoped consumers can resolve it during bootstrap.
  const editorViewTargetService = workbenchStore.add(
    instantiation.createInstance(EditorViewTargetService),
  )
  services.set(IEditorViewTargetService, editorViewTargetService)
  // WebviewService is an Eager singleton (circular with IEditorGroupsService via
  // EditorResolverService, so no constructor injection); hand it a late lookup so
  // host-owned webview panels (window.createWebviewPanel) can open/reveal/close
  // their tab. Must go through the accessor — a raw services.get returns the
  // uninstantiated SyncDescriptor at this point.
  const webviewServiceInstance = instantiation.invokeFunction((accessor) =>
    accessor.get(IWebviewService),
  )
  if (webviewServiceInstance instanceof WebviewService) {
    webviewServiceInstance.setEditorGroupsAccessor(() => editorGroupsService)
    webviewServiceInstance.setWindowFocusAccessor(() => windowFocusService)
  }
  services.set(IOutputService, outputService)
  services.set(
    IOutputModelService,
    workbenchStore.add(instantiation.createInstance(OutputModelService)),
  )

  outputService.createChannel('All', 'aggregated')

  // Keyboard-shortcut troubleshooting sink (depends on IOutputService).
  services.set(
    IKeyboardDebugService,
    workbenchStore.add(instantiation.createInstance(KeyboardDebugService)),
  )

  // Workbench-wide Vim state: mode memory, root context keys, status bar.
  services.set(IVimModeService, workbenchStore.add(instantiation.createInstance(VimModeService)))

  // EditorResolverService depends on IInstantiationService + IEditorService +
  // IEditorGroupsService, all available now.
  const editorResolverService = instantiation.createInstance(EditorResolverService)
  services.set(IEditorResolverService, editorResolverService)

  // OutlineService: derives each editor group's active-editor symbol tree +
  // cursor symbol from the language features facade, so split-view breadcrumbs
  // each follow their own group. Needs IEditorGroupsService +
  // ILanguageFeaturesService, both set above.
  const outlineService = workbenchStore.add(instantiation.createInstance(OutlineService))
  services.set(IOutlineService, outlineService)

  // BreadcrumbsService: per-group controllers registered by the breadcrumb bars,
  // plus the root context keys the navigation commands are gated on.
  const breadcrumbsService = workbenchStore.add(instantiation.createInstance(BreadcrumbsService))
  services.set(IBreadcrumbsService, breadcrumbsService)

  // Services with @IStorageService dependencies go through DI.
  const viewDescriptorService = workbenchStore.add(
    instantiation.createInstance(ViewDescriptorService),
  )
  services.set(IViewDescriptorService, viewDescriptorService)
  const viewsService = workbenchStore.add(instantiation.createInstance(ViewsService))
  services.set(IViewsService, viewsService)
  const layoutService = workbenchStore.add(instantiation.createInstance(LayoutService))
  services.set(ILayoutService, layoutService)

  // FocusStack: bounded-size focus history backed by IFocusTrackerService.
  // Drives F6/Shift+F6 cross-Part navigation and Monaco blur arbitration; also
  // updates ViewContainerMemory whenever a view-scoped focus is recorded.
  const focusStackService = workbenchStore.add(instantiation.createInstance(FocusStackService))
  services.set(IFocusStackService, focusStackService)

  const recentFilesService = workbenchStore.add(instantiation.createInstance(RecentFilesService))
  services.set(IRecentFilesService, recentFilesService)

  // Ctrl+Tab switch targets. Constructed after FocusStack — it subscribes to
  // that service to fold view focus into the same recency list as editors.
  const recentTargetsService = workbenchStore.add(
    instantiation.createInstance(RecentTargetsService),
  )
  services.set(IRecentTargetsService, recentTargetsService)

  const closedEditorsService = workbenchStore.add(
    instantiation.createInstance(ClosedEditorsService),
  )
  services.set(IClosedEditorsService, closedEditorsService)

  // Always-on interaction responsiveness floor (Event Timing + LoAF observers).
  // Observers only attach when InteractionPerfContribution starts the service
  // (default on) — registration here is inert state.
  const interactionPerfService = workbenchStore.add(
    instantiation.createInstance(InteractionPerfService),
  )
  services.set(IInteractionPerfService, interactionPerfService)

  // IDialogService — React-portal-backed; <DialogHost /> is mounted by Workbench.
  const dialogService = workbenchStore.add(new RendererDialogService())
  services.set(IDialogService, dialogService)

  // INotificationService — per-window, renderer-only. <NotificationsToast /> and
  // <NotificationsCenter /> are mounted as portals by Workbench.
  const notificationService = workbenchStore.add(instantiation.createInstance(NotificationService))
  services.set(INotificationService, notificationService)

  // Auxiliary editor windows need the notification/logging services above plus
  // the editor groups + window registries; construct before contributions so
  // workspace restore can recreate them.
  const auxiliaryEditorWindowService = workbenchStore.add(
    instantiation.createInstance(AuxiliaryEditorWindowService),
  )
  services.set(IAuxiliaryEditorWindowService, auxiliaryEditorWindowService)
  // Route unhandled errors to the sticky Error toast so they're visible to users.
  // Same-fingerprint toasts are suppressed for a cooldown (VSCode dedups on
  // identical messages within 1s; fingerprinting survives line-noise better),
  // and every toast carries a Copy Details action so a user report includes
  // the stack without needing DevTools.
  const ERROR_TOAST_COOLDOWN_MS = 5000
  const recentErrorToasts = new Map<string, number>()
  setUnexpectedErrorHandler((e) => {
    if (isBenignError(e)) return
    const detail = e instanceof Error ? (e.stack ?? e.message) : String(e)
    rootLogger.error(detail)
    const message = e instanceof Error ? e.message : String(e)
    const fingerprint =
      e instanceof Error ? computeErrorFingerprint(e.stack, e.message) : message.slice(0, 80)
    const now = Date.now()
    const lastShown = recentErrorToasts.get(fingerprint) ?? 0
    if (now - lastShown < ERROR_TOAST_COOLDOWN_MS) return
    recentErrorToasts.set(fingerprint, now)
    // Bound the map: drop entries whose cooldown has long expired.
    if (recentErrorToasts.size > 50) {
      for (const [key, ts] of recentErrorToasts) {
        if (now - ts > ERROR_TOAST_COOLDOWN_MS * 10) recentErrorToasts.delete(key)
      }
    }
    notificationService.notify({
      severity: Severity.Error,
      message,
      sticky: true,
      actions: [
        {
          label: localize('errorToast.copyDetails', 'Copy Details'),
          run: () => {
            copyText(`${message}\n\n${detail}`)
          },
        },
      ],
    })
  })

  // IUndoRedoService — generic undo/redo stack (ported from VSCode). Depends on
  // IDialogService + INotificationService (both registered above). Consumed by
  // the Explorer's reversible file operations.
  const undoRedoService = instantiation.createInstance(UndoRedoService)
  services.set(IUndoRedoService, undoRedoService)

  // Inline (ghost-text) AI completions. Depends on IAiModelService + config/
  // logger from the container, plus INotificationService (registered above).
  const inlineCompletionService = workbenchStore.add(
    instantiation.createInstance(InlineCompletionService),
  )
  services.set(IInlineCompletionService, inlineCompletionService)

  // Explorer tree state — single instance for the renderer; depends on
  // IWorkspaceService + IFileService so it must be created via DI.
  const explorerTreeService = workbenchStore.add(instantiation.createInstance(ExplorerTreeService))
  services.set(IExplorerTreeService, explorerTreeService)

  // Reversible Explorer file operations (create/rename/move/copy/delete), pushing
  // each onto IUndoRedoService so Ctrl+Z / Ctrl+Y in the Explorer work. Depends on
  // the tree + IFileService + IUndoRedoService (all registered above).
  const explorerFileOperationService = instantiation.createInstance(ExplorerFileOperationService)
  services.set(IExplorerFileOperationService, explorerFileOperationService)

  // Remote Explorer data aggregation — folds the remote-status facade +
  // GLOBAL storage (manually-added SSH hosts) into observables the view renders.
  // Depends on IRemoteStatusService + IStorageService so it is created via DI.
  const remoteExplorerService = workbenchStore.add(
    instantiation.createInstance(RemoteExplorerService),
  )
  services.set(IRemoteExplorerService, remoteExplorerService)

  // Per-window connect intent — main broadcasts connection state to every
  // renderer, so the status bar must only surface an in-flight bring-up that
  // THIS window initiated (Connect to Host / WSL before the folder opens).
  const remoteConnectIntentService = workbenchStore.add(new RemoteConnectIntentService())
  services.set(IRemoteConnectIntentService, remoteConnectIntentService)

  // ACP (Agent Client Protocol) services. PathPolicy needs static platform/home
  // args; ClientService brings together host + permission + IFileService +
  // IOutputService; SessionService owns Session state and drives the connection.
  const acpPathPolicy = new AcpPathPolicy({
    platform,
    home: typeof window.ipc?.home === 'string' ? window.ipc.home : '',
  })
  services.set(IAcpPathPolicy, acpPathPolicy)
  const acpClientService = workbenchStore.add(instantiation.createInstance(AcpClientService))
  services.set(IAcpClientService, acpClientService)
  // Extension-contributed MCP servers (declarative `contributes.mcpServers`):
  // resolved runtime source, lowest-priority layer of the MCP merge pipeline.
  // Set before AcpSessionService, which injects it.
  const extensionMcpServersService = workbenchStore.add(
    instantiation.createInstance(ExtensionMcpServersService),
  )
  services.set(IExtensionMcpServersService, extensionMcpServersService)
  // MCP server default enablement (storage-backed, GLOBAL + WORKSPACE scopes,
  // workspace wins). Set before AcpSessionService, which injects it.
  const mcpServerEnablementService = workbenchStore.add(
    instantiation.createInstance(McpServerEnablementService),
  )
  services.set(IMcpServerEnablementService, mcpServerEnablementService)
  // Agent-owned MCP config imports (claude `~/.claude.json` + codex
  // `config.toml`), per-agent layers of the MCP merge pipeline. Set before
  // AcpSessionService, which injects it.
  const agentMcpConfigService = workbenchStore.add(
    instantiation.createInstance(AgentMcpConfigService),
  )
  services.set(IAgentMcpConfigService, agentMcpConfigService)
  // History + agent-defaults are registerSingleton services injected by
  // AcpSessionService (materialized here); AcpInitContribution drives their
  // initialize() on the lifecycle timeline.
  const acpSessionService = workbenchStore.add(instantiation.createInstance(AcpSessionService))
  services.set(IAcpSessionService, acpSessionService)

  // Global prompt input history: persisted across workspaces/worktrees in GLOBAL scope.
  const acpPromptHistoryService = workbenchStore.add(
    instantiation.createInstance(AcpPromptHistoryService),
  )
  services.set(IAcpPromptHistoryService, acpPromptHistoryService)

  // Recently-sent slash command names: persisted globally to rank completions.
  const acpSlashCommandUsageService = workbenchStore.add(
    instantiation.createInstance(AcpSlashCommandUsageService),
  )
  services.set(IAcpSlashCommandUsageService, acpSlashCommandUsageService)

  // Renderer-only ACP chat UI state. ChatWidget tracks focused ChatBody for
  // single-target action dispatch and session-specific focusing.
  const acpChatWidgetService = workbenchStore.add(
    instantiation.createInstance(AcpChatWidgetService),
  )
  services.set(IAcpChatWidgetService, acpChatWidgetService)

  // Reverse channel: main's cross-window session switcher lists/reveals this
  // window's live sessions. Registered after IAcpSessionService is set; the
  // service's other deps (chat location, history) are DI singletons.
  ipcService.registerChannel(
    ServiceChannels.RendererSessions,
    ProxyChannel.fromService(instantiation.createInstance(RendererSessionsService)),
  )

  // The mobile bridge injects IScmService (remote windows report git state
  // through their renderer SCM), so register it before creating the bridge.
  const scmService = workbenchStore.add(new ScmService())
  services.set(IScmService, scmService)

  // Session delivery orchestration (commit → cherry-pick → confirm → push →
  // sync worktrees). Registered before the mobile bridge, which injects it.
  const sessionDeliveryService = workbenchStore.add(
    instantiation.createInstance(SessionDeliveryService),
  )
  services.set(ISessionDeliveryService, sessionDeliveryService)

  // Publishing a session branch (no main changes) shares the delivery service
  // for its cross-window busy guard.
  const sessionBranchPushService = workbenchStore.add(
    instantiation.createInstance(SessionBranchPushService),
  )
  services.set(ISessionBranchPushService, sessionBranchPushService)

  // Extension-contributed chat context providers (`#` popover entries); each
  // entry resolves host-side into the item that ends up in the prompt. Must be
  // registered before the mobile bridge, which injects it.
  services.set(
    IChatContextService,
    workbenchStore.add(instantiation.createInstance(ChatContextService)),
  )

  // Official-subscription usage (Claude plan windows / Codex rate limits).
  // The mobile bridge also reads the same snapshots.
  const subscriptionUsageService = workbenchStore.add(
    instantiation.createInstance(SubscriptionUsageService),
  )
  services.set(ISubscriptionUsageService, subscriptionUsageService)

  // Reverse channel: main's mobile gateway calls into this window (M2 projects
  // ACP sessions through it). Created through DI so it can observe the session
  // service and history; it does no work until a phone subscribes.
  ipcService.registerChannel(
    ServiceChannels.MobileBridge,
    ProxyChannel.fromService(workbenchStore.add(instantiation.createInstance(MobileBridgeService))),
  )

  // Reverse channel for agent triggers: main's scheduler starts / cancels runs
  // in the window that owns the trigger's workspace and probes its trust state.
  // Constructed through DI (it injects the automated-session service) and
  // registered after MobileBridge so the ACP session service already exists.
  ipcService.registerChannel(
    ServiceChannels.TriggerRunHost,
    ProxyChannel.fromService(workbenchStore.add(instantiation.createInstance(TriggerRunHost))),
  )

  // Timeline model (file-history providers from extensions); the built-in
  // TimelineView renders it. Needs IContextKeyService (timelineHasProvider).
  services.set(ITimelineService, workbenchStore.add(instantiation.createInstance(TimelineService)))

  // Extension-contributed tree views (contributes.views + TreeDataProvider);
  // ExtensionTreeView components render the pulled item cache.
  services.set(
    ITreeViewsService,
    workbenchStore.add(instantiation.createInstance(TreeViewsService)),
  )

  // Git status decorations derived from the SCM model; colours Explorer rows and
  // editor tabs by file change state.
  const scmDecorationsService = workbenchStore.add(
    instantiation.createInstance(ScmDecorationsService),
  )
  services.set(IScmDecorationsService, scmDecorationsService)

  // Git-ignored files/folders render dimmed in the Explorer and editor tabs; a
  // batch-resolved cache backed by the owning provider's checkIgnore command.
  const scmIgnoredResourcesService = workbenchStore.add(
    instantiation.createInstance(ScmIgnoredResourcesService),
  )
  services.set(IScmIgnoredResourcesService, scmIgnoredResourcesService)

  // On-disk-but-unpublished changes (p4 files modified but never `p4 edit`), resolved
  // on demand through the owning provider's checkWorkingTree command.
  const scmWorkingTreeHintService = workbenchStore.add(
    instantiation.createInstance(ScmWorkingTreeHintService),
  )
  services.set(IScmWorkingTreeHintService, scmWorkingTreeHintService)

  // Server-side behind-head state (p4 have < head), probed on demand per visible
  // row through the owning provider's checkBehind command; the provider pushes the
  // actual ↓ decoration through supplementary decorations.
  const scmBehindHintService = workbenchStore.add(
    instantiation.createInstance(ScmBehindHintService),
  )
  services.set(IScmBehindHintService, scmBehindHintService)

  // Holds the active editor's dirty-diff regions and the `quickDiffDecorationCount`
  // context key; consumed by the "go to next/previous change" commands. Eager so the
  // context key is seeded before any when-clause evaluates.
  services.set(
    IDirtyDiffNavigationService,
    instantiation.createInstance(DirtyDiffNavigationService),
  )

  // Extension enablement (global + workspace scopes). Set before the host client
  // and workbench facade, both of which inject it.
  const extensionEnablementService = workbenchStore.add(
    instantiation.createInstance(ExtensionEnablementService),
  )
  services.set(IExtensionEnablementService, extensionEnablementService)

  // Trusted-view components (contributes.trustedViews): registry, module
  // loading and per-mount sessions. Created before the extension host client,
  // which injects it into the HostConnection wiring.
  services.set(
    ITrustedViewService,
    workbenchStore.add(instantiation.createInstance(TrustedViewService)),
  )

  const extensionHostClientService = workbenchStore.add(
    instantiation.createInstance(ExtensionHostClientService),
  )
  services.set(IExtensionHostClientService, extensionHostClientService)

  // Extensions UI facade: aggregates installed (management) + built-in +
  // marketplace (gallery) into one view model. The Extensions view + detail
  // editor depend only on this; it owns no wire logic beyond the proxies.
  const extensionsWorkbenchService = workbenchStore.add(
    instantiation.createInstance(ExtensionsWorkbenchService),
  )
  services.set(IExtensionsWorkbenchService, extensionsWorkbenchService)

  // Extension update cycles: reads the auto-update settings and applies the policy.
  // Set after the facade it drives; the scheduling contribution injects it.
  const extensionsUpdateService = workbenchStore.add(
    instantiation.createInstance(ExtensionsUpdateService),
  )
  services.set(IExtensionsUpdateService, extensionsUpdateService)

  // MCP tool replay debugger: opens a tab per (session, server) and drives
  // IMcpClientService. Injects IAcpSessionService (layered config) and the
  // editor groups service, so it is created after both are registered.
  const mcpDebugService = workbenchStore.add(instantiation.createInstance(McpDebugService))
  services.set(IMcpDebugService, mcpDebugService)

  // Warm the built-in guide-doc cache from disk before contributions run:
  // WorkspaceRestoreContribution deserializes DocEditorInput tabs synchronously
  // during restore, and DocEditorInput.getName()/isDocId read this cache. A
  // failure degrades to "no docs" (tabs drop, Help opens an empty doc) rather
  // than blocking startup.
  try {
    const docsService = ProxyChannel.toService<IDocsService>(
      ipcService.getChannel(ServiceChannels.Docs),
    )
    initDocRegistry(await docsService.getDocs())
  } catch (err) {
    rootLogger.warn(`doc registry warm-up failed: ${(err as Error).message}`)
  }

  // Register all built-in contributions + actions (side-effect import) so the
  // ContributionService below can instantiate them by phase. UserSettingsSync +
  // UserKeybindings loads are driven by ConfigInitContribution (BlockStartup).
  mark(PerfMarks.rendererWillImportContributions)
  await contributionsModulePromise
  mark(PerfMarks.rendererDidImportContributions)

  // ContributionService wires lifecycle → built-in contributions auto-instantiate.
  // The side-effect import at the top of this file populated the registry.
  const contributionService = workbenchStore.add(instantiation.createInstance(ContributionService))
  services.set(IContributionService, contributionService)

  // Create default output channel
  const mainChannel = outputService.createChannel(localize('app.name', 'Universe Editor'))
  mainChannel.appendLine('[Workbench] Starting up…')

  // Advance to Ready before mounting React (triggers BlockRestore contributions)
  mark(PerfMarks.rendererWillRestore)
  lifecycle.setPhase(LifecyclePhase.Ready)
  // BlockRestore contributions (incl. WorkspaceRestoreContribution rebuilding
  // editor groups) are scheduled as when(Ready).then(...) microtasks. Await the
  // barrier so those callbacks have run before we mark, isolating their cost
  // (willRestore → didBlockRestore) from the parallel load() group below.
  await lifecycle.when(LifecyclePhase.Ready)
  mark(PerfMarks.rendererDidBlockRestore)

  // E2E probe: only attaches when the app was launched with UNIVERSE_E2E=1.
  // Bootstrap focus restore (below) is fire-and-forget and lands AFTER
  // LifecyclePhase.Restored, so specs that gate on whenRestored() would race it.
  // Expose a settle signal so a spec can wait for the one-shot startup focus to
  // land before it drives focus somewhere else.
  let resolveBootstrapFocusSettled: () => void
  const bootstrapFocusSettled = new Promise<void>((resolve) => {
    resolveBootstrapFocusSettled = resolve
  })
  const terminalManagerService = instantiation.invokeFunction((a) => a.get(ITerminalManagerService))
  const d = installE2EProbeIfEnabled({
    commandService,
    contextKeyService,
    lifecycleService: lifecycle,
    editorService,
    editorGroupsService,
    auxiliaryEditorWindowService,
    workbenchWindowService,
    editorResolverService,
    statusBarService: instantiation.invokeFunction((a) => a.get(IStatusBarService)),
    notificationService,
    workspaceService,
    windowsService: services.get(IWindowsService) as IWindowsService,
    layoutService,
    viewsService,
    viewDescriptorService,
    configurationService,
    storageService: instantiation.invokeFunction((a) => a.get(IStorageService)),
    acpSessionService,
    acpSessionHistoryService: instantiation.invokeFunction((a) => a.get(IAcpSessionHistoryService)),
    sessionChangeTrackerService: instantiation.invokeFunction((a) =>
      a.get(ISessionChangeTrackerService),
    ),
    bugRecorderClient: bugRecorder,
    mcpServerEnablementService,
    extensionMcpServersService,
    outputService,
    updateService: services.get(IUpdateService) as IUpdateService,
    terminalService: services.get(ITerminalService) as ITerminalService,
    terminalManagerService,
    terminalXtermService: instantiation.invokeFunction((a) => a.get(ITerminalXtermService)),
    scmService,
    scmIgnoredResourcesService,
    scmDecorationsService,
    scmWorkingTreeHintService,
    scmBehindHintService,
    recentTargetsService,
    languageFeaturesService: instantiation.invokeFunction((a) => a.get(ILanguageFeaturesService)),
    outlineService,
    editorViewTargetService,
    timelineService: instantiation.invokeFunction((a) => a.get(ITimelineService)),
    treeViewsService: instantiation.invokeFunction((a) => a.get(ITreeViewsService)),
    aiDebugService: services.get(IAiDebugService) as IAiDebugService,
    aiModelService,
    timerService: instantiation.invokeFunction((a) => a.get(ITimerService)),
    interactionPerfService,
    memoryPressureService: services.get(IMemoryPressureService) as IMemoryPressureService,
    diagnosticsService: services.get(IDiagnosticsService) as IDiagnosticsService,
    explorerTreeService,
    fileService: services.get(IFileService) as IFileService,
    textSearchMainService: services.get(ITextSearchMainService) as ITextSearchMainService,
    fileWatcherService: services.get(IFileWatcherService) as IFileWatcherService,
    remoteStatusService: services.get(IRemoteStatusService) as IRemoteStatusService,
    extensionManagementService: services.get(
      IExtensionManagementService,
    ) as IExtensionManagementService,
    extensionGalleryService: services.get(IExtensionGalleryService) as IExtensionGalleryService,
    extensionEnablementService,
    extensionHostClientService,
    extensionsWorkbenchService,
    extensionsUpdateService,
    outputModelService: instantiation.invokeFunction((a) => a.get(IOutputModelService)),
    loggerService,
    userKeybindingsService: instantiation.invokeFunction((a) => a.get(IUserKeybindingsService)),
    userSettingsSync: instantiation.invokeFunction((a) => a.get(IUserSettingsSyncService)),
    themeService,
    fileClipboardService: services.get(IFileClipboardService) as IFileClipboardService,
    mobileGatewayService: services.get(IMobileGatewayService) as IMobileGatewayService,
    triggerMainService: instantiation.invokeFunction((a) => a.get(ITriggerMainService)),
    bootstrapFocusSettled,
    computeTeardownLeakReport: snapshotLeaks,
  })
  workbenchStore.add(d)

  // Seed default layout / view / terminal state so the workbench can mount
  // immediately — WITHOUT blocking on main-side workspace-storage hydration.
  // The persisted per-workspace state is applied afterwards by the non-blocking
  // reconcile below; the observables driving the React tree update in place
  // (and WorkbenchLayout re-`resize()`s the Allotment when `sizes` changes), so
  // there is no first-paint barrier waiting on a heavy git workspace.
  mark(PerfMarks.rendererWillLoadServices)
  layoutService.loadDefaults()
  viewDescriptorService.loadDefaults()
  viewsService.loadDefaults()
  terminalManagerService.loadDefaults()
  rootLogger.info('bootstrap defaults ready')
  mark(PerfMarks.rendererDidRestoreServices)

  // Surface any Disposable leak report left by the previous session. We always
  // consume (which deletes the file) so a stale report doesn't outlive its
  // usefulness; production renderer has tracker === null and never writes,
  // so we skip the consume call entirely there.
  if (tracker) {
    void rendererLeakService
      .consumePendingReport()
      .then((report) => {
        if (!report) return
        const channel =
          outputService.getChannel('Disposable Leaks') ??
          outputService.createChannel('Disposable Leaks')
        channel.appendLine(
          `[${new Date(report.capturedAt).toISOString()}] source=${report.source} count=${report.count}`,
        )
        channel.appendLine(report.details)
        channel.appendLine('')
        notificationService.notify({
          severity: Severity.Warning,
          message: localize(
            'reload.leakDetected.message',
            'Detected {count} un-disposed Disposable(s)',
            { count: report.count },
          ),
          sticky: true,
          actions: [
            {
              label: localize('common.details', 'Details'),
              run: () => {
                revealOutputPanel(layoutService, viewsService, 'command')
                outputService.setActiveChannel('Disposable Leaks')
              },
            },
          ],
        })
      })
      .catch((err: unknown) => {
        rootLogger.warn(`disposableLeak consume failed: ${(err as Error).message}`)
      })
  }

  // Mount
  const rootEl = document.getElementById('root')
  if (!rootEl) throw new Error('[bootstrap] #root element not found')

  const [{ Workbench }, { WorkbenchErrorBoundary }] = await workbenchModulesPromise

  mark(PerfMarks.rendererWillMountReact)
  reactRoot = createRoot(rootEl, {
    // React 19 unmounts the whole root when an error escapes every boundary
    // (e.g. a second throw while swapping in the boundary's fallback). The
    // default handler only funnels through reportError → window.onerror, where
    // the benign-error filter can swallow it without a trace — a black window
    // with live services and zero log lines (CI case 71). Log unconditionally
    // here so a dead tree always leaves a record, then keep the standard
    // handler chain (toast + telemetry) running.
    onUncaughtError: (error, info) => {
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
      rootLogger.error(
        `[react] uncaught error — root unmounted: ${detail}${info.componentStack ?? ''}`,
      )
      onUnexpectedError(error)
    },
    onRecoverableError: (error) => {
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
      rootLogger.warn(`[react] recoverable error: ${detail}`)
    },
  })
  reactRoot.render(
    <StrictMode>
      <WorkbenchErrorBoundary logger={rootLogger}>
        <TooltipProvider resolveShortcut={resolveShortcut}>
          <Workbench instantiation={instantiation} lifecycle={lifecycle} />
        </TooltipProvider>
      </WorkbenchErrorBoundary>
    </StrictMode>,
  )
  rootLogger.info('bootstrap mounted')
  mark(PerfMarks.rendererDidMount)

  // Reconcile persisted per-workspace state AFTER mount, off the first-paint
  // critical path. Each reconcile waits internally for the main-side workspace
  // hydration (onDidChangeWorkspaceScope) and then applies via observables:
  //   - layout: sizes/visible observables → WorkbenchLayout re-`resize()`s Allotment
  //   - views/viewDescriptor/terminal: observable-driven, update in place
  // Fire-and-forget: a slow or absent hydration (empty window) must not hold up
  // anything user-visible. Each per-service completion still stamps its original
  // mark so a heavy workspace's dominant restore stays observable by offset.
  void Promise.all([
    layoutService.reconcileFromStorage().then(() => mark(PerfMarks.rendererDidLoadLayout)),
    viewDescriptorService
      .reconcileFromStorage()
      .then(() => mark(PerfMarks.rendererDidLoadViewDescriptor)),
    viewsService.reconcileFromStorage().then(() => mark(PerfMarks.rendererDidLoadViews)),
    terminalManagerService
      .reconcileFromStorage()
      .then(() => mark(PerfMarks.rendererDidLoadTerminals)),
  ])
    .then(() => {
      rootLogger.info('bootstrap workspace state reconciled')
      mark(PerfMarks.rendererDidReconcileWorkspaceState)
      return restoreWorkbenchFocus(
        editorGroupsService,
        layoutService,
        contextKeyService,
        viewsService,
        viewDescriptorService,
        instantiation.invokeFunction((a) => a.get(IStorageService)),
      )
    })
    .then((result) => {
      rootLogger.debug(
        `bootstrap focus restored target=${result.target} ok=${result.ok}` +
          (result.viewId ? ` view=${result.viewId}` : ''),
      )
    })
    .catch((err: unknown) => {
      rootLogger.warn(`workspace state reconcile failed: ${(err as Error).message}`)
    })
    .finally(() => resolveBootstrapFocusSettled())
}

void bootstrapWorkbench()
