import { app, dialog, Menu, protocol } from 'electron'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  DisposableTracker,
  setDisposableTracker,
  installConsoleInterceptor,
  getOriginalConsole,
  InstantiationService,
  ServiceCollection,
  getSingletonServiceDescriptors,
  ILoggerService,
  IFileSearchService,
  IFileService,
  formatIpcFrameAlert,
  isEqualOrParentResource,
  localize,
  LogFloodFold,
  LogLevel,
  mark,
  normalizePlatform,
  setIpcFrameDiagnostics,
  URI,
} from '@universe-editor/platform'
import { version as EXTENSION_API_VERSION } from '@universe-editor/extension-api'
import { initializeMainNls } from '../shared/i18n/bootstrap.js'
import { PerfMarks } from '../shared/perf/marks.js'
import {
  DEEP_LINK_PROTOCOL,
  deepLinkFilePath,
  deepLinkToOpenerTarget,
  isDeepLink,
  parseDeepLink,
  resolveAgentDeepLinkCwd,
  type DeepLinkTarget,
} from '../shared/deepLink.js'
import {
  FRAME_SEND_FAILURE_PATTERN,
  installMainProtocolDispatcher,
  markRendererFramesUnreachable,
} from './ipc/electronProtocol.js'
import {
  findAppEntryPath,
  hasAgentSessionsFlag,
  hasBackgroundFlag,
  hasQuitFlag,
  parseFileToOpen,
  parseQuitSkipSession,
} from './cliArgs.js'
import {
  emptyAgentSessionsSnapshot,
  sendAgentSessionsPayload,
  serializeAgentSessionsSnapshot,
  startAgentSessionsResponseServer,
  type AgentSessionsResponseServer,
} from './agentSessionsCli.js'
import { resolveFromRepo } from './repoPaths.js'
import { getAppVersion } from './appVersion.js'
import { installImageProtocol, IMAGE_SCHEME_PRIVILEGE } from './ipc/imageProtocol.js'
import { APP_SCHEME_PRIVILEGE, installAppProtocolHandler } from './ipc/resourceProtocol.js'
import { LogMainService, ILogMainService } from './services/log/logMainService.js'
import { IBugRecorderService } from '../shared/ipc/bugRecorderService.js'
import type { BugRecordingMainService } from './services/bugRecording/bugRecordingMainService.js'
import { WindowMainService } from './services/window/windowMainService.js'
import { WindowsJumpList } from './services/window/windowsJumpList.js'
import {
  BackgroundModeMainService,
  HIDDEN_NOTICE_STORAGE_KEY,
} from './services/backgroundMode/backgroundModeMainService.js'
import { UpdateMainService } from './services/update/updateMainService.js'
import type { SessionSwitcherMainService } from './services/sessionSwitcher/sessionSwitcherMainService.js'
import type { ConfigLocationMainService } from './services/configLocation/configLocationMainService.js'
import { IConfigLocationService } from '../shared/ipc/configLocationService.js'
import { IAiModelMainService } from '../shared/ipc/aiModelService.js'
import { IAiDebugService } from '../shared/ipc/aiDebugService.js'
import { IRemoteSchemaService } from '../shared/ipc/remoteSchemaService.js'
import { IRemoteStatusService } from '../shared/ipc/remoteStatusService.js'
import type { RemoteStatusMainService } from './services/remoteStatus/remoteStatusMainService.js'
import { IResourceAccessService } from '../shared/ipc/resourceAccessService.js'
import { IEnvironmentSnapshotService } from '../shared/ipc/environmentSnapshotService.js'
import { IFileClipboardService } from '../shared/ipc/fileClipboardService.js'
import { IProcessMonitorService } from '../shared/ipc/processMonitorService.js'
import { IRecentWorkspacesService } from './services/workspace/recentWorkspacesMainService.js'
import { IWatcherProcessService } from '@universe-editor/node-services'
import { IRemoteConnectionService } from './services/remote/remoteConnectionMainService.js'
import {
  IDisposableLeakService,
  IDiagnosticsService,
  IErrorSinkService,
  IIssueReporterService,
  IExchangeRateService,
  IPingService,
  IPerformanceMarksService,
} from '../shared/ipc/services.js'
import { IAcpHostService } from '../shared/ipc/acpHostService.js'
import { IMcpClientService } from '../shared/ipc/mcpClientService.js'
import { AcpHostMainService } from './services/acpHost/acpHostMainService.js'
import type { AcpTerminalMainService } from './services/acpTerminal/acpTerminalMainService.js'
import { McpClientMainService } from './services/mcpClient/mcpClientMainService.js'
import { IExtensionHostService } from '../shared/ipc/extensionHostService.js'
import { ExtensionHostMainService } from './services/extensionHost/extensionHostMainService.js'
import { IExtensionManagementService } from '../shared/ipc/extensionManagementService.js'
import { IExtensionGalleryService } from '../shared/ipc/extensionGalleryService.js'
import { IAcpTerminalService } from '../shared/ipc/acpTerminalService.js'
import { IClaudeBinaryService } from '../shared/ipc/claudeBinaryService.js'
import { IClaudeConfigService } from '../shared/ipc/claudeConfigService.js'
import { ICodexBinaryService } from '../shared/ipc/codexBinaryService.js'
import { ICodexConfigService } from '../shared/ipc/codexConfigService.js'
import { IUpdateService } from '../shared/ipc/updateService.js'
import { IReleaseNotesService } from '../shared/ipc/releaseNotesService.js'
import { IDocsService } from '../shared/ipc/docsService.js'
import { ISessionSwitcherService } from '../shared/ipc/sessionSwitcher.js'
import { IMobileGatewayService } from '../shared/ipc/mobileGatewayService.js'
import type { MobileGatewayMainService } from './services/mobileGateway/mobileGatewayMainService.js'
import { ITriggerMainService } from '../shared/ipc/triggerService.js'
import type { TriggerMainService } from './services/triggers/triggerMainService.js'
import { ITextSearchMainService } from '@universe-editor/platform'
import { installMainErrorHandlers } from './errors.js'
import {
  installCrashReporter,
  installChildProcessGoneLogging,
  installProcessMetricsLogging,
} from './crashMonitoring.js'
import {
  SystemMemorySampler,
  disposeSharedSystemMemorySampler,
  setSharedSystemMemorySampler,
} from './services/diagnostics/systemMemorySampler.js'
import { ErrorSinkMainService } from './services/telemetry/errorSinkMainService.js'
import { DiagnosticsMainService } from './services/diagnostics/diagnosticsMainService.js'
import {
  armSessionSentinel,
  disarmSessionSentinel,
  readAbnormalExitReport,
  shouldDefaultToRestoreSkip,
  shouldOfferRestoreSkip,
} from './sessionSentinel.js'
import { concludeAbnormalExit, type ForensicsLine } from './abnormalExitConclusion.js'
import { readExitScene } from './exitSceneForensics.js'
import { readMainExitRecord } from './mainExitForensics.js'
import { startMainExitWatchdog, type MainExitWatchdog } from './mainExitWatchdog.js'
import { collectWerEvents } from './werForensics.js'
import { applyProductIdentity, resolveProductIdentity } from './productPaths.js'
import {
  EnvironmentMainService,
  IEnvironmentMainService,
} from './environment/environmentMainService.js'
import { getDefaultStorage, IMainStorageService } from './storage.js'
import { loadSession } from './windowsSession.js'
import {
  clearShutdownTrace,
  readShutdownTrace,
  recordShutdownMark,
} from './services/update/updateShutdownTrace.js'
import {
  initProcessLifecycle,
  processLifecycle,
  resolveProcessJobAddonPath,
} from './services/process/processLifecycle.js'
import type { ApplicationServices } from './window/scopedServicesFactory.js'
import { VimInputMethodSharedState } from './services/vimInputMethod/vimInputMethodMainService.js'
// Side-effect: registers all application-singleton main services with registerSingleton.
import './services/main-services.js'

// Stamp the OS process-creation time as the earliest mark (before mainDidStart)
// so the pre-JS gap — spawn → first line here — shows up in the startup timeline.
// getCreationTime() returns epoch ms, the same base as the perf polyfill's Date.now().
const _processCreatedAt = process.getCreationTime()
if (_processCreatedAt !== null) {
  mark(PerfMarks.mainProcessCreated, { startTime: _processCreatedAt })
}

mark(PerfMarks.mainDidStart)

// Post-update first launch: fold the previous process's cross-process shutdown
// trace (click → will-quit.end, in epoch ms) into a single timeline and expose
// the otherwise-invisible NSIS-install + relaunch gap (will-quit.end → this
// process's OS creation time). Logged once, then the trace file is deleted.
function logShutdownTraceIfPresent(log: (msg: string) => void): void {
  const entries = readShutdownTrace()
  if (!entries) return
  const parts: string[] = []
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1]
    const cur = entries[i]
    if (!prev || !cur) continue
    parts.push(`${prev.label}→${cur.label}:${Math.round(cur.at - prev.at)}ms`)
  }
  const last = entries[entries.length - 1]
  if (last && _processCreatedAt !== null) {
    // The dominant post-update cost: from the old process's final synchronous
    // mark to the new process being created by the OS (NSIS overwrite + AV
    // first-scan of the freshly written exe/asar + relaunch).
    parts.push(`${last.label}→processCreated:${Math.round(_processCreatedAt - last.at)}ms`)
  }
  const first = entries[0]
  const total =
    first && _processCreatedAt !== null ? Math.round(_processCreatedAt - first.at) : undefined
  log(
    `update shutdown trace${total !== undefined ? ` clickToRelaunch=${total}ms` : ''} [${parts.join(', ')}]`,
  )
  clearShutdownTrace()
}

// Must run before app.whenReady(): Electron only accepts privileged-scheme
// registration during this window, and ONLY ONCE — every custom scheme must be
// registered in this single call, or a later call overwrites the earlier list.
protocol.registerSchemesAsPrivileged([IMAGE_SCHEME_PRIVILEGE, APP_SCHEME_PRIVILEGE])

// Single entry point for CLI args / env vars / deployment config. Must be built
// before any app.getPath('userData') call (e.g. new LogMainService()). The file
// source is appended later (resolveFileConfig), once userData is resolved.
const environmentService = new EnvironmentMainService({
  argv: process.argv,
  env: process.env,
  isDev: import.meta.env.DEV,
})

// A `universe-editor://` deep link is passed just like a file path (as a plain
// argv entry on Windows / Linux). Pick it out separately so it routes through
// the opener rather than being treated as a file to open.
function parseDeepLinkArg(argv: readonly string[]): DeepLinkTarget | undefined {
  const raw = argv.find((a) => isDeepLink(a))
  return raw ? parseDeepLink(raw) : undefined
}

const startupPath = parseFileToOpen(process.argv, app.isPackaged)
const startupDeepLink = parseDeepLinkArg(process.argv)
const startupQuitRequested = hasQuitFlag(process.argv)
const startupAgentSessionsRequested = hasAgentSessionsFlag(process.argv)
// macOS launches login items itself (no argv flag), so ask LaunchServices.
const loginItemBackground =
  process.platform === 'darwin' &&
  app.isPackaged &&
  app.getLoginItemSettings().wasOpenedAtLogin === true
// Either way this is only a request: the windowless path is taken later and
// only when background mode is really active and no explicit target was given.
const requestedBackground = environmentService.background || loginItemBackground

// Resolve product identity once (pure): reused for the --version/--help banner
// and for applyProductIdentity below.
const productIdentity = resolveProductIdentity(environmentService.toResolveEnv())

// CLI commands that print and exit. Handle before any setup (console interceptor,
// single-instance lock) so output reaches the real stdout and a second launch with
// --help/--version isn't forwarded to a running instance.
if (environmentService.shouldPrintVersion) {
  // Electron (GUI subsystem) outputs \r\n when attaching to the parent console on Windows,
  // leaving a blank line before our output. Move up one line and clear it.
  if (process.platform === 'win32' && process.stdout.isTTY) process.stdout.write('\x1b[1A\x1b[2K')
  process.stdout.write(
    environmentService.formatVersion(productIdentity.productName, getAppVersion(), [
      `Extension API ${EXTENSION_API_VERSION}`,
      `Electron ${process.versions.electron}`,
      `Node ${process.versions.node}`,
    ]) + '\n',
  )
  app.exit(0)
} else if (environmentService.shouldPrintHelp) {
  if (process.platform === 'win32' && process.stdout.isTTY) process.stdout.write('\x1b[1A\x1b[2K')
  process.stdout.write(
    environmentService.formatHelp(productIdentity.productName, getAppVersion()) + '\n',
  )
  app.exit(0)
}

// Switch productName / userData / AppUserModelId based on dev vs release vs E2E.
// Must run before any `app.getPath('userData')` call (e.g. new LogMainService()).
applyProductIdentity(app, productIdentity)

// Native crashes bypass uncaughtException and the file logger entirely — local
// minidumps are the only way to diagnose a silent quit after the fact.
installCrashReporter()

// Register as the OS handler for `universe-editor://` deep links. On Windows the
// packaged exe path + args must be passed explicitly so a protocol launch
// re-enters this binary; on macOS the association is declared in the plist and
// links arrive via the `open-url` event. E2E opts out (isolated instances must
// not fight over the OS-wide association).
if (!environmentService.isE2E) {
  if (process.platform === 'win32' && !app.isPackaged) {
    // Dev: the main script is the first non-switch argv token, not necessarily
    // argv[1] (debuggers and Playwright inject switches ahead of it). Register
    // electron.exe with the script path so `electron main.js universe-editor://…`
    // round-trips.
    app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL, process.execPath, [
      resolve(findAppEntryPath(process.argv) ?? process.argv[1] ?? ''),
    ])
  } else {
    app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL)
  }
}

// Dev-only: track Disposable leaks. Report on process exit.
if (import.meta.env.DEV) {
  const tracker = new DisposableTracker()
  setDisposableTracker(tracker)
  process.on('exit', () => {
    const report = tracker.computeLeakingDisposables()
    if (report) {
      getOriginalConsole().warn(
        `[main] ${report.leaks.length} Disposable leak(s) detected:\n${report.details}`,
      )
    }
  })
}

// Dev-only: enable Chromium remote debugging port so VS Code's Chrome debugger
// can attach to the renderer process. Activated via VSCODE_RENDERER_DEBUG=1
// (set by the VS Code task in .vscode/tasks.json). Must be called before app.whenReady().
if (import.meta.env.DEV && environmentService.rendererDebug) {
  app.commandLine.appendSwitch('remote-debugging-port', '9222')
}

// Install global error handlers as early as possible (before any async work).
const logMainService = new LogMainService()
const mainLogger = logMainService.createLogger({ id: 'main', name: 'Main' })
// Structured error sink (errors.jsonl). Constructed beside the log service so
// every failure path below — including main's own uncaughtException — is
// machine-readable, not just a text line. Preset into the DI collection later.
const errorSink = new ErrorSinkMainService(
  {
    sessionDir: logMainService.getSessionDir(),
    sessionId: logMainService.getSessionId(),
    appVersion: getAppVersion(),
    piiPaths: [
      app.getPath('userData'),
      homedir(),
      app.getAppPath(),
      app.getPath('temp'),
      logMainService.getLogRoot(),
    ],
  },
  logMainService,
)
installMainErrorHandlers(mainLogger, (event, error) => errorSink.recordLocal(event, error))

// Frame-guard sink. Installed here because this is the first point where both the file
// logger and the structured error sink exist, and it is still well before any IPC server
// is registered — so no frame can be refused unobserved. A refused frame is a real
// functional failure (a file that will not open), not just a perf note, so it goes to the
// structured sink as well as the log.
setIpcFrameDiagnostics({
  onWarn: (info) => mainLogger.warn(`[ipc] ${formatIpcFrameAlert(info)}`),
  onOversized: (info) => {
    const message = `[ipc] ${formatIpcFrameAlert(info)}`
    mainLogger.error(message)
    errorSink.recordLocal('ipcFrameTooLarge', new Error(message))
  },
})

/**
 * Forensics lines each carry their own level — a memory-growth warning must not
 * read like a crash record — so the prefix is applied here and the conclusion
 * module stays free of logging.
 */
function logForensicsLine(line: ForensicsLine): void {
  const text = `abnormal-exit forensics: ${line.text}`
  if (line.level === 'error') mainLogger.error(text)
  else if (line.level === 'warn') mainLogger.warn(text)
  else mainLogger.info(text)
}

// Route console.* through the log system so ad-hoc console output and
// third-party library noise reach the Console channel (and therefore the
// Output panel) without requiring stdout/DevTools to be open.
const consoleLogger = logMainService.createLogger({ id: 'console', name: 'Console' })
// Node's own process warnings arrive on console.error in the Electron main
// process. Deprecation warnings (e.g. DEP0180 `fs.Stats`, triggered once per
// packaged launch by Electron's asar wrapper — electron/electron#47390) are
// diagnostic noise we cannot act on, not application errors. Demote them so
// they don't trip error-level consumers (ErrorLogAutoRevealContribution would
// pop the Output panel on launch).
const NODE_DEPRECATION_RE = /^\(node:\d+\) \[DEP\d+\] DeprecationWarning:/
// A frame that died without an observable event makes every send print
// "Error sending from webFrameMain" — 225 identical entries in the shipped crash, enough
// to bury the real cause and (since log entries are forwarded to the renderer over the
// same protocol) to keep the failing send alive on its own. Each occurrence also closes
// every protocol gate, so the loop stops at its source instead of relying on the fold.
// Folded by a constant key rather than the line itself: Electron appends a varying tail
// (the frame's own error text), and a key that changes with it would fold nothing.
const FRAME_SEND_FAILURE_KEY = 'frame-send-failure'
const frameSendFold = new LogFloodFold(1000)
const consoleInterceptor = installConsoleInterceptor({
  logger: consoleLogger,
  reclassify: (text, level) =>
    level === LogLevel.Error && NODE_DEPRECATION_RE.test(text) ? LogLevel.Warning : level,
  suppress: (text, level) => {
    if (level !== LogLevel.Error || !FRAME_SEND_FAILURE_PATTERN.test(text)) return false
    markRendererFramesUnreachable()
    const outcome = frameSendFold.admit(FRAME_SEND_FAILURE_KEY, Date.now())
    if (outcome.folded > 0) {
      mainLogger.warn(`[ipc] ${outcome.folded} further frame-send failures suppressed`)
    }
    return !outcome.log
  },
})

installChildProcessGoneLogging(mainLogger, (event, error) => errorSink.recordLocal(event, error))
// Before any child process can be spawned: binds the Windows Job Object addon (if present).
initProcessLifecycle(
  logMainService.createLogger({ id: 'processLifecycle', name: 'Process Lifecycle' }),
)
// System commit/physical readings, shared by the metrics log below and (later)
// heap-snapshot admission. Started here, and never awaited: the first reading is a
// spawned PowerShell query that must not sit on the startup path. Logged on the metrics
// channel so a fold ("the query has been failing for 40 minutes") lands in the same file
// as the samples it explains, and folded there because a broken WMI repeats forever.
const systemMemorySampler = new SystemMemorySampler({
  logger: logMainService.createLogger({ id: 'processMetrics', name: 'Process Metrics' }),
})
setSharedSystemMemorySampler(systemMemorySampler)
const processMetricsLogging = installProcessMetricsLogging(logMainService, {
  // Late-bound: the process monitor is a DI service built lazily on first use, and this
  // timer is installed before the container exists. Until it is up, the tree walk is
  // simply skipped — the app-metrics loop still records the curve.
  listProcessTree: () =>
    applicationServices
      ? applicationServices.processMonitor.resolveProcesses().then((s) => s.root)
      : Promise.resolve(undefined),
  readSystemMemory: () => systemMemorySampler.latest(),
})

const e2eEnabled = environmentService.isE2E
// E2E 静默模式：多 worker 并行冷启动不抢前台焦点。UNIVERSE_E2E_SHOW=1 关闭，恢复有头调试。
const silentE2E = e2eEnabled && !process.env['UNIVERSE_E2E_SHOW']
// Extension-development mode (--extension-development-path): like E2E, each dev
// host is an independent process — joining single-instance negotiation would
// just focus the already-open main instance and drop the dev args on the floor
// (second-instance has no consumer for them). userData is isolated by the
// ExtDev flavor (productPaths), so settings never cross-contaminate.
const extDevEnabled = environmentService.isExtensionDevelopment

// E2E：Playwright 多 worker 会并发开多个互相遮挡的窗口；Chromium 对被遮挡/
// 后台窗口节流计时器与渲染，使 3 秒通知自动已读等时序相关 UI 偶发失败。
// 关闭全部后台节流，让 E2E 时序与前台窗口一致。必须在 app.whenReady() 之前。
if (e2eEnabled) {
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  // E2E 不测渲染性能，而 GPU 进程在无 GPU 的 runner / 虚拟机上会反复崩溃：
  // 崩溃被记成 error 日志 → ErrorLogAutoRevealContribution 自动打开 Output 面板
  // 并抢走焦点，让正在驱动焦点的无关用例随机失败（workbench/viewSizes 键盘缩放）。
  // 软件合成本来就是 Linux CI（Xvfb）的渲染路径，e2e 结果因此跨平台一致。
  app.disableHardwareAcceleration()
}

/** Write to a stdio stream and wait for the bytes to flush before exiting. */
async function writeCliStream(stream: NodeJS.WriteStream, text: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = () => resolve()
    stream.once('error', done)
    stream.write(text, done)
  })
}

async function printAgentSessionsResponse(server: AgentSessionsResponseServer): Promise<void> {
  let exitCode = 0
  try {
    await writeCliStream(process.stdout, await server.response)
  } catch (error) {
    exitCode = 1
    await writeCliStream(
      process.stderr,
      `[agent-sessions] ${error instanceof Error ? error.message : String(error)}\n`,
    )
  } finally {
    server.dispose()
  }
  // A read-only query must not reach will-quit (it would disarm the previous
  // session's crash sentinel); process.exit also skips Electron teardown here.
  process.exit(exitCode)
}

/** Primary side: aggregate every window's sessions and answer the second instance. */
async function answerAgentSessionsQuery(additionalData: unknown): Promise<void> {
  const pipeName = (additionalData as { agentSessionsPipe?: unknown } | undefined)
    ?.agentSessionsPipe
  if (typeof pipeName !== 'string') {
    mainLogger.warn('second-instance --agent-sessions: missing response pipe')
    return
  }
  try {
    // The handshake can fire before startup finishes; services must not be
    // materialized ahead of the normal whenReady sequence.
    await app.whenReady()
    const snapshot = await getOrCreateServices().app.sessionSwitcher.queryAgentSessions()
    const sent = await sendAgentSessionsPayload(pipeName, serializeAgentSessionsSnapshot(snapshot))
    if (!sent) mainLogger.warn('second-instance --agent-sessions: response pipe unreachable')
  } catch (error) {
    mainLogger.error(`second-instance --agent-sessions failed: ${String(error)}`)
  }
}

// Single-instance lock: a second launch focuses the existing window instead of
// starting a rival process. Required for the auto-update restart-to-install flow
// (quitAndInstall relaunches the app). E2E spawns many isolated instances (each
// with its own userData dir), so it opts out — as does extension-development
// mode (see above).
//
// `--agent-sessions` needs its response socket listening before the handshake:
// the primary answers during `requestSingleInstanceLock`.
const agentSessionsServer = startupAgentSessionsRequested
  ? startAgentSessionsResponseServer()
  : undefined
const hasSingleInstanceLock =
  e2eEnabled ||
  extDevEnabled ||
  app.requestSingleInstanceLock(
    agentSessionsServer ? { agentSessionsPipe: agentSessionsServer.pipeName } : undefined,
  )
if (!hasSingleInstanceLock) {
  if (agentSessionsServer) {
    // Second instance for `--agent-sessions`: print the primary's answer on
    // stdout, then exit. Do not call app.quit() — that would close the socket
    // before the answer arrives.
    void printAgentSessionsResponse(agentSessionsServer)
  } else {
    app.quit()
  }
} else {
  app.on('second-instance', (_event, argv, workingDirectory, additionalData) => {
    // `--quit` is an external File → Exit: go straight through app.quit() so
    // before-quit snapshots the full window set before any close handler runs.
    // Never fall through to file/deep-link routing below.
    if (hasQuitFlag(argv)) {
      // The refresh skill names its own agent session so the quit gate exempts
      // exactly that session (its work is being intentionally interrupted);
      // every other running session still prompts.
      const skipSessionId = parseQuitSkipSession(argv)
      if (skipSessionId) windowMainService?.prepareQuitSkipSessions([skipSessionId])
      mainLogger.info(
        `second-instance --quit${skipSessionId ? ` skipSession=${skipSessionId}` : ''}`,
      )
      app.quit()
      return
    }
    if (hasAgentSessionsFlag(argv)) {
      mainLogger.info('second-instance --agent-sessions')
      void answerAgentSessionsQuery(additionalData)
      return
    }
    // A login-item launch while the app is already running must not surface a
    // window. With an explicit target the branches below still route it.
    if (
      hasBackgroundFlag(argv) &&
      parseDeepLinkArg(argv) === undefined &&
      parseFileToOpen(argv, app.isPackaged) === undefined
    ) {
      mainLogger.info('second-instance --background: no target, ignored')
      return
    }
    const deepLink = parseDeepLinkArg(argv)
    if (deepLink) {
      routeDeepLink(deepLink)
      return
    }
    const argPath = parseFileToOpen(argv, app.isPackaged)
    const services = getOrCreateServices()

    void (async () => {
      // Resolve relative paths (e.g. ".") against the second instance's working
      // directory, not this (first) process's cwd.
      const resolvedPath = argPath ? resolve(workingDirectory, argPath) : undefined

      if (resolvedPath) {
        const stat = await fs.stat(resolvedPath).catch(() => null)
        if (stat?.isDirectory()) {
          await services.windows.openWindowForFolder(URI.file(resolvedPath))
          return
        }
      } else {
        // A bare re-launch (e.g. clicking the app icon while already running)
        // carries no file/folder. Background mode restores the most recently
        // hidden window; otherwise match VSCode and open a fresh empty window.
        if (backgroundMode?.isActive() === true) {
          await backgroundMode.showPrimaryWindow()
          return
        }
        await services.windows.createWindow({})
        return
      }

      // Route the file to the window whose workspace contains it; else the
      // focused/first window. focusWindow reveals a hidden target (background mode).
      let targetWindowId: number | undefined
      if (resolvedPath) {
        const fileUri = URI.file(resolvedPath)
        for (const info of services.windows.getOpenWindowInfos()) {
          const folder = info.folder
          if (folder) {
            const revived = URI.revive(folder)
            if (!revived) continue
            if (isEqualOrParentResource(fileUri, revived, normalizePlatform(process.platform))) {
              targetWindowId = info.id
              break
            }
          }
        }
      }
      if (targetWindowId === undefined) {
        targetWindowId =
          services.windows.getFocusedWindowId() ?? services.windows.getWindows()[0]?.id
      }

      if (targetWindowId !== undefined) {
        services.windows.focusWindow(targetWindowId)
        if (resolvedPath) {
          services.windows
            .getWindowById(targetWindowId)
            ?.webContents.send('ue:open-file', resolvedPath)
        }
      } else {
        void services.windows.createWindow(resolvedPath ? { fileToOpen: resolvedPath } : {})
      }
    })()
  })
}

// macOS delivers `universe-editor://` links through this event rather than argv.
// May fire before app.whenReady() (cold launch from a link), so routeDeepLink
// tolerates a not-yet-created window by opening one.
app.on('open-url', (event, url) => {
  if (!isDeepLink(url)) return
  event.preventDefault()
  const target = parseDeepLink(url)
  if (target) routeDeepLink(target)
})

/**
 * Route a parsed deep link to a window and forward it to that window's renderer,
 * which turns it back into an IOpenerService.open call. A file link prefers the
 * window whose workspace contains the file; a command link goes to the focused
 * (or first) window. With no window open yet, one is created.
 *
 * An agent link is different: its session must run in the workspace rooted at
 * the link's `cwd` (absent → the user's home directory), so it goes to the
 * window whose workspace IS that directory — opening one first when none
 * matches. `openWindowForFolder` owns that match-or-open logic and forwards the
 * link to whichever window it resolves.
 */
function routeDeepLink(target: DeepLinkTarget): void {
  const services = getOrCreateServices()

  if (target.kind === 'agentPrompt') {
    const cwd = resolveAgentDeepLinkCwd(target.cwd, homedir())
    void services.windows.openWindowForFolder(
      URI.file(cwd),
      undefined,
      deepLinkToOpenerTarget({ ...target, cwd }),
    )
    return
  }

  const filePath = deepLinkFilePath(target)

  let targetWindowId: number | undefined
  if (filePath) {
    const fileUri = URI.file(filePath)
    for (const info of services.windows.getOpenWindowInfos()) {
      const folder = info.folder ? URI.revive(info.folder) : undefined
      if (folder && isEqualOrParentResource(fileUri, folder, normalizePlatform(process.platform))) {
        targetWindowId = info.id
        break
      }
    }
  }
  if (targetWindowId === undefined) {
    targetWindowId = services.windows.getFocusedWindowId() ?? services.windows.getWindows()[0]?.id
  }

  if (targetWindowId !== undefined) {
    services.windows.focusWindow(targetWindowId)
    services.windows
      .getWindowById(targetWindowId)
      ?.webContents.send('ue:open-uri', deepLinkToOpenerTarget(target))
  } else {
    void services.windows.createWindow({ deepLink: deepLinkToOpenerTarget(target) })
  }
}

// Application-singleton services — shared across all windows, owned by the root
// DI container. The container disposes every materialized service on will-quit.
let rootInstantiation: InstantiationService | null = null
let applicationServices: ApplicationServices | null = null
let windowMainService: WindowMainService | null = null
let windowsJumpList: WindowsJumpList | null = null
let backgroundMode: BackgroundModeMainService | null = null
let mainExitWatchdog: MainExitWatchdog | undefined
let mainExitWatchdogStop: Promise<void> | undefined
// 打包后的 Windows 任务栏 / Alt+Tab 图标来自可执行文件内嵌图标（electron-builder `win.icon`）。
// 给 BrowserWindow.icon 传 asar 内路径会用一个加载失败的空图标把它覆盖成默认 Electron 图标，
// 所以仅在 dev（运行的是通用 electron.exe）下显式设置，并使用专属的 dev 图标以区分发布版。
const appIconPath =
  process.platform === 'win32' && !app.isPackaged
    ? join(import.meta.dirname, '../../public/icon-dev.ico')
    : undefined

// The tray icon must live outside app.asar (same reason as appIconPath); dev
// reads the source tree, packaged reads the staged runtime resources.
const trayIconPath = app.isPackaged
  ? join(process.resourcesPath, 'tray/icon.ico')
  : join(import.meta.dirname, '../../public/icon.ico')

interface E2EMainBackgroundModeProbe {
  isActive(): boolean
  show(): Promise<void>
  exit(): void
  hiddenWindowIds(): readonly number[]
}

interface E2EMainProbe {
  readonly backgroundMode: E2EMainBackgroundModeProbe
}

/** Main-process probe for specs that must run with zero visible windows. */
function installE2EMainProbe(windows: WindowMainService): void {
  if (!e2eEnabled) return
  const probe: E2EMainProbe = {
    backgroundMode: {
      isActive: () => backgroundMode?.isActive() === true,
      show: () => backgroundMode?.showPrimaryWindow() ?? Promise.resolve(),
      exit: () => backgroundMode?.exit(),
      hiddenWindowIds: () => windows.getHiddenWindowInfos().map((info) => info.id),
    },
  }
  ;(globalThis as unknown as { __E2E_MAIN__?: E2EMainProbe }).__E2E_MAIN__ = probe
}

function getOrCreateServices(): { app: ApplicationServices; windows: WindowMainService } {
  if (!applicationServices) {
    mainLogger.info('create application services')
    // Phase two: userData is resolved, so the deployment config file can now be
    // layered in (lowest priority) before services that read it are constructed.
    // The bundled product defaults (galleryUrl etc.) rank below cli/env/user-file:
    // packaged reads resources/product.json (staged by runtime-resources.mjs), dev
    // reads build/product.dev.json (via resolveFromRepo — `pnpm dev` runs
    // `electron .` while `pnpm dev:run` runs a file entry, so getAppPath() differs).
    // E2E stays on the OSS "no marketplace" default.
    const productConfigFile = environmentService.isE2E
      ? undefined
      : app.isPackaged
        ? join(process.resourcesPath, 'product.json')
        : resolveFromRepo('build/product.dev.json')
    environmentService.resolveFileConfig(app.getPath('userData'), productConfigFile)

    // Root DI container. Preset instances (constructed before the container,
    // because they resolve userData / log paths) + the declaratively-registered
    // singletons feed the collection; the container then materializes services on
    // demand, injecting @ILoggerService etc.
    const collection = new ServiceCollection()
    collection.set(ILoggerService, logMainService)
    collection.set(ILogMainService, logMainService)
    collection.set(IEnvironmentMainService, environmentService)
    collection.set(IMainStorageService, getDefaultStorage())
    collection.set(IErrorSinkService, errorSink)
    for (const [id, descriptor] of getSingletonServiceDescriptors()) {
      if (!collection.has(id)) collection.set(id, descriptor)
    }
    rootInstantiation = new InstantiationService(collection)

    applicationServices = rootInstantiation.invokeFunction((accessor) => ({
      ping: accessor.get(IPingService),
      fileSystem: accessor.get(IFileService),
      fileClipboard: accessor.get(IFileClipboardService),
      fileSearch: accessor.get(IFileSearchService),
      textSearch: accessor.get(ITextSearchMainService),
      recentWorkspaces: accessor.get(IRecentWorkspacesService),
      acpHost: accessor.get(IAcpHostService) as AcpHostMainService,
      mcpClient: accessor.get(IMcpClientService) as McpClientMainService,
      extensionHost: accessor.get(IExtensionHostService) as ExtensionHostMainService,
      extensionManagement: accessor.get(IExtensionManagementService),
      extensionGallery: accessor.get(IExtensionGalleryService),
      acpTerminal: accessor.get(IAcpTerminalService) as AcpTerminalMainService,
      claudeBinary: accessor.get(IClaudeBinaryService),
      claudeConfig: accessor.get(IClaudeConfigService),
      codexBinary: accessor.get(ICodexBinaryService),
      codexConfig: accessor.get(ICodexConfigService),
      disposableLeak: accessor.get(IDisposableLeakService),
      update: accessor.get(IUpdateService) as UpdateMainService,
      releaseNotes: accessor.get(IReleaseNotesService),
      docs: accessor.get(IDocsService),
      performance: accessor.get(IPerformanceMarksService),
      aiModel: accessor.get(IAiModelMainService),
      aiDebug: accessor.get(IAiDebugService),
      remoteSchema: accessor.get(IRemoteSchemaService),
      exchangeRate: accessor.get(IExchangeRateService),
      resourceAccess: accessor.get(IResourceAccessService),
      environmentSnapshot: accessor.get(IEnvironmentSnapshotService),
      errorSink: accessor.get(IErrorSinkService) as ErrorSinkMainService,
      diagnostics: accessor.get(IDiagnosticsService) as DiagnosticsMainService,
      bugRecorder: accessor.get(IBugRecorderService) as BugRecordingMainService,
      issueReporter: accessor.get(IIssueReporterService),
      processMonitor: accessor.get(IProcessMonitorService),
      sessionSwitcher: accessor.get(ISessionSwitcherService) as SessionSwitcherMainService,
      configLocation: accessor.get(IConfigLocationService) as ConfigLocationMainService,
      watcherProcess: accessor.get(IWatcherProcessService),
      remoteConnection: accessor.get(IRemoteConnectionService),
      remoteStatus: accessor.get(IRemoteStatusService) as RemoteStatusMainService,
      mobileGateway: accessor.get(IMobileGatewayService) as MobileGatewayMainService,
      triggers: accessor.get(ITriggerMainService) as TriggerMainService,
      vimInputMethodState: new VimInputMethodSharedState(),
    }))
  }
  if (!windowMainService) {
    windowMainService = new WindowMainService({
      appServices: applicationServices,
      logService: logMainService,
      e2eEnabled,
      silentE2E,
      extensionDevelopment: extDevEnabled,
      rendererDebug: environmentService.rendererDebug,
      ...(appIconPath ? { appIconPath } : {}),
      preloadPath: join(import.meta.dirname, '../preload/index.cjs'),
      auxiliaryPreloadPath: join(import.meta.dirname, '../preload/auxiliary.cjs'),
      rendererUrl: environmentService.rendererUrl,
      getConfigDir: () => applicationServices!.configLocation.currentDir,
      getConfigurationDefaults: () => environmentService.configurationDefaults,
      backgroundMode: {
        // Late-bound: BackgroundModeMainService is constructed after this service
        // and reads the same closures at call time.
        isActive: () => backgroundMode?.isActive() === true,
        shouldHideOnClose: () => backgroundMode?.shouldHideOnClose() === true,
        onWindowHiddenByUser: (windowId) => backgroundMode?.onWindowHiddenByUser(windowId),
      },
      hasRunningSessions: (windowId) =>
        applicationServices!.sessionSwitcher.getWindowSessionCounts(windowId).running > 0,
    })
    // Gate quitAndInstall behind the same running-session veto a normal quit runs.
    // Without this, electron-updater spawns the installer before before-quit can
    // veto, so a cancelled confirm still installs. confirmQuit polls every window.
    const windows = windowMainService
    applicationServices.mobileGateway.setWindowProvider(windows)
    applicationServices.triggers.setWindowProvider(windows)
    // Phone report reads follow the trigger scheduler's local/remote routing.
    applicationServices.mobileGateway.setTriggerReportReader((runId, authority) =>
      applicationServices!.triggers.readRunReport(runId, authority),
    )
    applicationServices.update.setQuitConfirmer((requestingWindowId) =>
      windows.confirmQuit(requestingWindowId),
    )
    // Stop Remote Server closes every window scoped to that authority (after
    // their shutdown veto) before tearing the server down.
    applicationServices.remoteStatus.setWindowsParticipant(windows)
    // Screenshots need a live BrowserWindow, which only exists once the window
    // service is up — the recorder is constructed before it.
    applicationServices.bugRecorder.setWindowProvider(() => {
      const id = windows.getFocusedWindowId()
      return id === null ? undefined : windows.getWindowById(id)
    })
    // 堆快照轮次同样需要迟到绑定；它捕获的身份必须来自这里（main）而不是载荷——总不能让
    // renderer 自己说「我是哪个 renderer」。`takeHeapSnapshot` 自己写文件：不建 CDP 连接、
    // 不强制 GC，对象图也从不经过本进程。
    applicationServices.diagnostics.setHeapSnapshotWindowHost({
      resolve: (windowId) => {
        const win = windows.getWindowById(windowId)
        if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return undefined
        return {
          windowId,
          webContentsId: win.webContents.id,
          pid: win.webContents.getOSProcessId(),
          navigationEpoch: windows.getRendererEpoch(windowId),
          takeHeapSnapshot: (path) => win.webContents.takeHeapSnapshot(path),
          isAlive: () => !win.isDestroyed() && !win.webContents.isDestroyed(),
          // 崩溃的 renderer 不是「窗口关了」：窗口还在，只是里面没有可测量的堆。
          isRendererAlive: () => !win.webContents.isCrashed(),
        }
      },
    })
    // Windows taskbar Jump List (right-click the pinned icon). Tracks the shared
    // recent-workspaces list; no-op on non-Windows platforms.
    windowsJumpList = new WindowsJumpList(applicationServices.recentWorkspaces, logMainService)
    backgroundMode = new BackgroundModeMainService({
      windows,
      gateway: applicationServices.mobileGateway,
      restoreSession: async () => {
        const list = await loadSession(getDefaultStorage())
        await windows.restoreSession(list)
      },
      createWindow: () => windows.createWindow({}),
      logger: logMainService.createLogger({ id: 'backgroundMode', name: 'Background Mode' }),
      e2eEnabled,
      platform: process.platform,
      isPackaged: app.isPackaged,
      getLoginItemOpenAtLogin: () => app.getLoginItemSettings().openAtLogin,
      trayIconPath,
      quit: () => app.quit(),
      sessionCounts: (windowId) =>
        applicationServices!.sessionSwitcher.getWindowSessionCounts(windowId),
      hasSessionSubscribers: (windowId) =>
        applicationServices!.mobileGateway.hasSessionSubscribers(windowId),
      update: {
        getState: () => applicationServices!.update.getState(),
        onDidChangeState: applicationServices!.update.onDidChangeState,
        quitAndInstall: () => applicationServices!.update.quitAndInstall(),
      },
      readHiddenNoticeShown: async () =>
        (await getDefaultStorage().get<boolean>(HIDDEN_NOTICE_STORAGE_KEY)) === true,
      markHiddenNoticeShown: () => getDefaultStorage().set(HIDDEN_NOTICE_STORAGE_KEY, true),
    })
    void backgroundMode.initialize()
    installE2EMainProbe(windows)
  }
  return { app: applicationServices, windows: windowMainService }
}

installMainProtocolDispatcher()

async function loadMainSettingsText(): Promise<string> {
  // Must read the same file the renderer does: settings.json lives in configDir,
  // which `--config-dir` can relocate away from userData. Reading the wrong path
  // silently drops `workbench.language`, leaving main on the system locale while
  // the window uses the configured one — main-produced strings then arrive in the
  // wrong language.
  const dir = environmentService.configDir || app.getPath('userData')
  try {
    return await fs.readFile(join(dir, 'settings.json'), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
}

void app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return
  // Cold start with --agent-sessions (no instance to forward to): there are no
  // sessions to report. Print the empty snapshot and exit without a window.
  if (startupAgentSessionsRequested) {
    mainLogger.info('startup --agent-sessions: no running instance, reporting empty snapshot')
    agentSessionsServer?.dispose()
    await writeCliStream(
      process.stdout,
      serializeAgentSessionsSnapshot(emptyAgentSessionsSnapshot()),
    )
    // Hard exits (`app.exit` / `process.exit`) fault in this early whenReady
    // path on Electron 43; go through the normal quit. The sentinel was never
    // armed for this launch, so will-quit cannot disarm the previous one.
    app.quit()
    return
  }
  // Cold start with --quit (no instance to forward to): exit without creating a
  // window. Skip sentinel read/arm: this launch is not a session, so it must not
  // consume or overwrite the previous session's abnormal-exit evidence.
  if (startupQuitRequested) {
    mainLogger.info('startup --quit: exiting before creating a window')
    app.quit()
    return
  }
  mark(PerfMarks.mainAppReady)
  mainLogger.info(`app ready locale=${app.getLocale()} e2e=${e2eEnabled}`)

  // A leftover sentinel means the previous session died without reaching
  // will-quit (native crash / external kill). Say so up front, with any crash
  // dumps written since — the difference tells "crashed" apart from "killed".
  const abnormalExit = readAbnormalExitReport(app.getPath('userData'), app.getPath('crashDumps'))
  // The exit watchdog's record is the only witness that separates an external
  // TerminateProcess from a native crash when there is no dump and no WER event.
  // Read it before concluding anything; a missing file is itself evidence (the
  // watchdog was killed with the tree, or the machine went down).
  const previousMainExit = abnormalExit
    ? readMainExitRecord(join(logMainService.getLogRoot(), abnormalExit.previousSessionId))
    : undefined
  if (abnormalExit) {
    const lastAlive = new Date(abnormalExit.previousLastAliveAt).toISOString()
    const mainExitText =
      previousMainExit === undefined
        ? 'no exit-code record'
        : `exit code ${previousMainExit.exitCode} (${previousMainExit.exitCodeHex}) at ${new Date(previousMainExit.exitedAt).toISOString()}`
    mainLogger.error(
      `previous session ${abnormalExit.previousSessionId} terminated abnormally (no clean-shutdown record); ` +
        `last alive ≈ ${lastAlive}; ` +
        `main-process ${mainExitText}; ` +
        `consecutive=${abnormalExit.consecutiveAbnormalExits}; ` +
        (abnormalExit.crashDumps.length > 0
          ? `crash dumps: ${abnormalExit.crashDumps.join(', ')}`
          : 'no crash dump found'),
    )
    errorSink.recordLocal(
      'abnormalExit',
      `previous session ${abnormalExit.previousSessionId} terminated abnormally; lastAlive=${lastAlive}; consecutive=${abnormalExit.consecutiveAbnormalExits}; crashDumps=${abnormalExit.crashDumps.length}; mainExit=${previousMainExit?.exitCodeHex ?? 'unrecorded'}`,
    )
    // With no dump the cause has to be reconstructed from two witnesses the logs
    // already hold: the Windows event log separates crash/hang records from mere
    // warnings, and the previous session's own metrics tail says what was climbing
    // before the log stopped. Both are read here and resolved together so the
    // verdict is one line instead of facts nobody joins. Fire-and-forget —
    // startup must not wait on wevtutil.
    if (abnormalExit.crashDumps.length === 0) {
      const werPromise =
        process.platform === 'win32'
          ? collectWerEvents(basename(process.execPath), abnormalExit.previousStartedAt)
          : Promise.resolve(undefined)
      const scenePromise = readExitScene(
        logMainService.getLogRoot(),
        abnormalExit.previousSessionId,
      )
      void Promise.all([werPromise, scenePromise])
        .then(([werEvents, scene]) => {
          const conclusion = concludeAbnormalExit({
            crashDumpCount: abnormalExit.crashDumps.length,
            platform: process.platform,
            werEvents,
            scene,
            mainExit: previousMainExit,
            previousSessionId: abnormalExit.previousSessionId,
            lastAliveAt: abnormalExit.previousLastAliveAt,
          })
          for (const line of conclusion.lines) logForensicsLine(line)
          errorSink.recordLocal('abnormalExitForensics', conclusion.record)
        })
        .catch((error: unknown) => {
          // Swallowing this would delete the verdict on exactly the launch that
          // needed it; the startup path is already guarded, so report and move on.
          mainLogger.warn(`abnormal-exit forensics: conclusion failed: ${String(error)}`)
        })
    }
  }
  armSessionSentinel(
    app.getPath('userData'),
    logMainService.getSessionId(),
    abnormalExit?.consecutiveAbnormalExits ?? 0,
  )
  // The watchdog is the only witness to the real exit code after a native crash or
  // TerminateProcess. E2E deliberately kills/quits main as part of its checks and
  // asserts process-tree cleanup, so it runs without the extra detached child.
  if (!e2eEnabled) {
    mainExitWatchdog = startMainExitWatchdog({
      sessionDir: logMainService.getSessionDir(),
      execPath: process.execPath,
      addonPath: resolveProcessJobAddonPath(),
      logger: mainLogger,
    })
  }

  // Drop Electron's built-in application menu on Windows/Linux. Those platforms
  // render a self-drawn title bar (frame:false), so the default menu is invisible
  // yet still registers accelerators — notably Ctrl+R / Ctrl+Shift+R / F5, which
  // fire webContents.reload() directly, bypassing the confirmBeforeShutdown guard
  // and silently killing running sessions. Reload stays available through the
  // ReloadWindowAction command (Ctrl+Alt+R), which honours that guard. macOS is
  // excluded: it depends on the app menu for Cmd+Q/Cmd+C/Cmd+V and other standard
  // roles, so we leave its menu in place (matching VSCode).
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null)

  logShutdownTraceIfPresent((msg) => mainLogger.info(msg))
  installImageProtocol()
  installAppProtocolHandler(join(import.meta.dirname, '../renderer'))
  initializeMainNls(await loadMainSettingsText(), app.getLocale())
  const { windows, app: appServices } = getOrCreateServices()
  // Hand the abnormal-exit report to the diagnostics service before the first
  // window can ask for it (consume-once: exactly one window notifies).
  appServices.diagnostics.setAbnormalExitReport(abnormalExit)
  mark(PerfMarks.mainDidCreateServices)

  // getOrCreateServices() constructs and starts the background service; the
  // first config read is async, so the tray/active state is not final until now.
  if (requestedBackground) await backgroundMode?.whenReady()

  // Resolve an explicit startup target before any window decision: a launch
  // carrying a file/folder/deep link must restore normally even if it also has
  // `--background` (a stale or user-modified login item).
  let startupFolderUri: URI | undefined
  let startupFilePath: string | undefined
  if (startupPath) {
    const stat = await fs.stat(startupPath).catch(() => null)
    if (stat?.isDirectory()) {
      startupFolderUri = URI.file(resolve(startupPath))
    } else {
      startupFilePath = startupPath
    }
  }

  // Windowless only when the feature is actually active (tray ready) and the
  // launch asked for no specific target; otherwise a leftover login item would
  // leave an invisible process with no way to bring up a window.
  const backgroundLaunch =
    requestedBackground &&
    backgroundMode?.isActive() === true &&
    startupFolderUri === undefined &&
    startupFilePath === undefined &&
    startupDeepLink === undefined

  let sessionList: Awaited<ReturnType<typeof loadSession>> = []
  if (!backgroundLaunch) {
    sessionList = await loadSession(getDefaultStorage())

    // Two or more abnormal exits in a row with a workspace waiting to be restored
    // usually means the restore itself feeds the crash (e.g. a workspace whose
    // startup walk OOMs the main process). Offer a restore-free start to break
    // the loop before touching that workspace again. Recents keep the folders
    // reachable. Skipped in E2E: a native modal would deadlock the driver.
    if (
      abnormalExit &&
      shouldOfferRestoreSkip(abnormalExit.consecutiveAbnormalExits) &&
      sessionList.some((w) => w.workspace) &&
      !e2eEnabled
    ) {
      const defaultToSkip = shouldDefaultToRestoreSkip(abnormalExit.consecutiveAbnormalExits)
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        buttons: [
          localize('crashLoop.restore', 'Start Normally (Restore Workspace)'),
          localize('crashLoop.skip', 'Skip Restore (Open Empty Window)'),
        ],
        defaultId: defaultToSkip ? 1 : 0,
        cancelId: defaultToSkip ? 1 : 0,
        noLink: true,
        title: localize('crashLoop.title', 'Repeated Abnormal Exits'),
        message: localize(
          'crashLoop.message',
          'The application has exited abnormally {count} times in a row.',
          {
            count: String(abnormalExit.consecutiveAbnormalExits),
          },
        ),
        detail: localize(
          'crashLoop.detail',
          'The crashes may have been triggered by the previously opened workspace (for example, a directory containing a huge number of files). You can skip workspace restore this time and start with an empty window for troubleshooting; the previous folders remain reachable from "Recent".',
        ),
      })
      if (response === 1) {
        mainLogger.warn(
          `workspace restore skipped by user after ${abnormalExit.consecutiveAbnormalExits} consecutive abnormal exits`,
        )
        sessionList = []
      } else {
        mainLogger.info(
          `workspace restore kept despite ${abnormalExit.consecutiveAbnormalExits} consecutive abnormal exits`,
        )
      }
    }
  }

  if (backgroundLaunch) {
    mainLogger.info('background launch: skipping session restore and window creation')
  } else if (startupFolderUri) {
    if (sessionList.length > 0) await windows.restoreSession(sessionList)
    await windows.openWindowForFolder(startupFolderUri)
  } else {
    await windows.restoreSession(sessionList, startupFilePath)
  }

  // A `universe-editor://` link that cold-launched the app: the session is now
  // restored (windows exist), so route it to the best-matching one.
  if (startupDeepLink) routeDeepLink(startupDeepLink)

  setTimeout(() => {
    void logMainService.cleanupOldLogs(20).catch((err) => {
      mainLogger.warn(`cleanupOldLogs failed: ${(err as Error).message}`)
    })
  }, 5000)

  app.on('activate', () => {
    mainLogger.info('app activate')
    if (backgroundMode?.isActive() === true) {
      void backgroundMode.handleActivate()
      return
    }
    if (getOrCreateServices().windows.getWindows().length === 0) {
      void getOrCreateServices().windows.createWindow({})
    }
  })
})

/**
 * Reap the exit-code watchdog before the quit is finalized. Electron's native
 * teardown waits on every live child process, so a still-running watchdog (it
 * waits for us by design) leaves the browser window gone but the OS process
 * alive forever. Called only once the quit is committed — will-quit disarms the
 * sentinel, so no later launch reads the record the watchdog would have written.
 */
function stopMainExitWatchdog(): Promise<void> {
  if (mainExitWatchdogStop !== undefined) return mainExitWatchdogStop
  const watchdog = mainExitWatchdog
  mainExitWatchdog = undefined
  if (watchdog === undefined) return Promise.resolve()
  mainLogger.info('stopping exit watchdog for shutdown')
  mainExitWatchdogStop = watchdog.stop().then(() => {
    mainLogger.info('exit watchdog stopped')
    // Cleared only after the child is gone, so the re-entrant quit below passes
    // the guard instead of preventing itself forever.
    mainExitWatchdogStop = undefined
  })
  return mainExitWatchdogStop
}

app.on('window-all-closed', () => {
  mainLogger.info(`window-all-closed platform=${process.platform}`)
  if (process.platform !== 'darwin') {
    // Background mode keeps the process alive with no visible windows (the
    // gateway and tray are the UI). A confirmed quit must still exit.
    if (backgroundMode?.isActive() === true && windowMainService?.isQuitConfirmed() !== true) {
      mainLogger.info('window-all-closed: background mode keeps the app alive')
      return
    }
    app.quit()
  }
})

app.on('before-quit', (e) => {
  // Already cleared (or no windows yet): let the quit proceed and snapshot the
  // open-windows session before windows start closing, so the per-window close
  // handlers don't shrink the persisted list to empty.
  if (windowMainService?.isQuitConfirmed() || !windowMainService) {
    mainLogger.info('before-quit proceed')
    recordShutdownMark('beforeQuit.proceed')
    void windowMainService?.captureSessionForQuit()
    // A live watchdog child keeps Electron's native shutdown waiting on it forever
    // (the browser quits, the process never does). Reap it first, then quit again.
    if (mainExitWatchdog !== undefined || mainExitWatchdogStop !== undefined) {
      e.preventDefault()
      void stopMainExitWatchdog().then(() => app.quit())
    }
    return
  }
  // First pass: ask every window's renderer before committing to the quit, so
  // running sessions can be guarded. Veto cancels the quit entirely.
  mainLogger.info('before-quit confirm')
  e.preventDefault()
  if (windowMainService.isQuitConfirmationPending()) {
    // A second quit event (repeated Exit / Cmd+Q) must not start a parallel
    // confirmation and stack another prompt.
    mainLogger.info('before-quit confirmation already in flight')
    return
  }
  void (async () => {
    const ok = await windowMainService.confirmQuitFromPendingRequest()
    if (!ok) {
      mainLogger.info('quit vetoed by renderer')
      return
    }
    // Persist AND drain the write to disk before quitting. will-quit cannot await
    // async work, so the durable write must complete here; flushSync there is a
    // last-resort backstop.
    await windowMainService.captureSessionForQuit()
    await getDefaultStorage().flush()
    // Gracefully stop the extension hosts and AWAIT the stdin-EOF shutdown
    // cascade (host → deactivate typescript ext → CLI reaps tsserver). will-quit
    // is synchronous and can only hard-kill, which orphans a slow-starting
    // tsserver; draining the cascade here reaps the whole tree cleanly.
    await applicationServices?.extensionHost.stopAll().catch(() => undefined)
    // Same reason as the proceed branch above: the quit is committed, so the
    // exit-code watchdog has nothing left to record and must not outlive us.
    await stopMainExitWatchdog()
    app.quit()
  })()
})

app.on('will-quit', () => {
  mainLogger.info('will-quit')
  recordShutdownMark('willQuit.start')
  // Reaching will-quit at all is what "clean shutdown" means to the sentinel.
  disarmSessionSentinel(app.getPath('userData'))
  backgroundMode?.dispose()
  backgroundMode = null
  windowsJumpList?.dispose()
  windowMainService?.dispose()
  // Disposes every materialized application service (acpHost kills child
  // processes, recentWorkspaces flushes its writes, update tears down, etc.).
  rootInstantiation?.dispose()
  // After the services' own kills: terminates any job still holding grandchildren (tsserver…).
  processLifecycle.dispose()
  errorSink.dispose()
  // Synchronous: Electron does not wait for promises in will-quit, so a
  // fire-and-forget flush() could be truncated by process exit. flushSync writes
  // the latest in-memory state atomically before we return.
  getDefaultStorage().flushSync()
  consoleInterceptor.dispose()
  // Synchronous: clears the sampler's timer and kills any in-flight query child,
  // so nothing survives the process it was measuring.
  disposeSharedSystemMemorySampler()
  processMetricsLogging.dispose()
  logMainService.dispose()
  // Last synchronous mark before the process exits and the NSIS installer takes
  // over: the gap from here to the next launch's process-creation time is the
  // pure install + relaunch cost (see updateShutdownTrace.ts).
  recordShutdownMark('willQuit.end')
})
