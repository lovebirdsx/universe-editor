/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  WindowMainService: owns the full lifecycle of BrowserWindows — creation,
 *  IPC bootstrap, state tracking, and disposal. Also owns the multi-window
 *  session list: which windows (workspace + geometry + devtools) were open, so
 *  the app can restore them on next launch.
 *--------------------------------------------------------------------------------------------*/

import { BrowserWindow, dialog, shell } from 'electron'
import { basename } from 'node:path'
import { homedir } from 'node:os'
import {
  DisposableStore,
  Emitter,
  isEqualOrParentResource,
  localize,
  mark,
  normalizePlatform,
  normalizeRemoteAuthority,
  ShutdownReason,
  URI,
  type Event,
  type IDisposable,
  type IOpenWindowInfo,
  type IOpenWindowNewAgentSession,
  type IWindowRenderCrashInfo,
  type ShutdownConfirmationContext,
  type IWorkspace,
} from '@universe-editor/platform'
import { E2E_PROBE_ARGV_FLAG } from '../../../shared/e2e/contract.js'
import { EXTENSION_DEVELOPMENT_ARGV_FLAG } from '../../../shared/extensionDevelopment.js'
import {
  encodeConfigurationDefaultsArg,
  type ConfigurationDefaults,
} from '../../../shared/productDefaults.js'
import { PerfMarks } from '../../../shared/perf/marks.js'
import { APP_PROTOCOL_SCHEME, APP_SHELL_URL } from '../../ipc/resourceProtocol.js'
import { type IRendererLifecycleService } from '../../../shared/ipc/lifecycleService.js'
import { type LogMainService } from '../log/logMainService.js'
import { WorkspaceMainService } from '../workspace/workspaceMainService.js'
import {
  handleFolderOpenFailure,
  type IWorkspaceFolderOpenGuard,
} from '../workspace/folderOpenGuard.js'
import { ElectronFolderOpenGuard } from '../workspace/electronFolderOpenGuard.js'
import { applyWindowState, trackWindowState, type IWindowState } from '../../windowState.js'
import { observeDevToolsState } from '../../devToolsState.js'
import { getDefaultStorage, workspaceIdFromUri } from '../../storage.js'
import { loadWorkspaceGeometry, type IRestoreWindow } from '../../windowsSession.js'
import { canonicalizeWorkspaceFolderUri } from '../remote/remoteUri.js'
import { deriveWindowRemoteAuthority } from './windowRemoteAuthority.js'
import { WindowSessionStore, type IWindowSnapshotEntry } from './windowSessionStore.js'
import { createWindowScopedServices } from './windowScopeFactory.js'
import { AuxiliaryWindowsMainService } from './auxiliaryWindowsMainService.js'
import { summarizeRunningSessionsForPrompt } from '../sessionSwitcher/sessionSwitcherMainService.js'
import { planSessionPersist } from '../backgroundMode/backgroundModePolicy.js'
import { processRoleRegistry } from '../process/processRoleRegistry.js'
import { processLifecycle } from '../process/processLifecycle.js'
import { windowOwner } from '@universe-editor/node-services'
import type { ApplicationServices } from '../../window/scopedServicesFactory.js'

export interface ICreateWindowOptions {
  /** Workspace to restore into this window (session restore). Undefined/null → empty window. */
  readonly workspace?: IWorkspace | null
  /** Window geometry to restore. */
  readonly uiState?: IWindowState
  /** Whether DevTools should be opened. */
  readonly devToolsOpen?: boolean
  /** Absolute file path to open in the editor at startup (e.g. from CLI double-click). */
  readonly fileToOpen?: string
  /** ACP session id the renderer should resume once it is up (cross-worktree follow). */
  readonly sessionToOpen?: string
  /** Brand-new ACP session the renderer should create once it is up (foreign-folder follow). */
  readonly newAgentSession?: IOpenWindowNewAgentSession
  /** A `universe-editor://` deep link (as an opener-target string) to open at startup. */
  readonly deepLink?: string
  /** remote-ssh authority to scope an empty window to; a workspace folder wins when both are given. */
  readonly remoteAuthority?: string
  /** Create the window without showing it (tray background mode / phone-opened workspace). */
  readonly hidden?: boolean
}

/** One hidden window as reported to the tray menu. */
export interface IHiddenWindowInfo {
  readonly id: number
  readonly name: string
  readonly hiddenSeq: number
}

/**
 * Background-mode hooks injected as closures: WindowMainService is constructed
 * before BackgroundModeMainService, and the latter needs the service itself, so
 * a direct dependency would be circular.
 */
export interface IWindowBackgroundModeHooks {
  isActive(): boolean
  shouldHideOnClose(): boolean
  /** The user clicked X and the window was hidden instead of closed. */
  onWindowHiddenByUser?(windowId: number): void
}

export interface IWindowMainService {
  readonly onDidChangeWindows: Event<void>
  /** Fires with the window id whenever a window becomes the focused/top window. */
  readonly onDidChangeFocusedWindow: Event<number>
  createWindow(opts?: ICreateWindowOptions): Promise<number>
  restoreSession(list: readonly IRestoreWindow[], fileToOpen?: string): Promise<void>
  focusWindow(id: number): void
  /**
   * The app's "top" window id: the OS-focused window, falling back to the last
   * focused (still-alive) window, then the first open window, else null.
   */
  getFocusedWindowId(): number | null
  getWindowById(id: number): BrowserWindow | undefined
  getWindows(): ReadonlyArray<BrowserWindow>
  /**
   * Renderer generation for a window, bumped on every main-frame navigation (reload and
   * crash-reload included). Anything that binds work to a specific renderer — a heap
   * snapshot round, above all — records this and compares it again after each await:
   * the same window id with a different epoch is a different JS heap.
   */
  getRendererEpoch(windowId: number): number
  getOpenWindowInfos(): IOpenWindowInfo[]
  /** Hide a window without closing it; its renderer and sessions stay alive. */
  hideWindow(id: number): void
  /** Show a hidden window again (applies its saved geometry on first show). */
  revealWindow(id: number): void
  isWindowHidden(id: number): boolean
  /** Hidden windows, oldest hide first, for the tray's "hidden windows" submenu. */
  getHiddenWindowInfos(): readonly IHiddenWindowInfo[]
  getVisibleWindowCount(): number
  getWindowCount(): number
  revealAllHiddenWindows(): void
  /**
   * Close a window without the renderer shutdown veto. No-op while a quit is
   * already in flight or its confirmation is pending.
   */
  closeWindowWithoutVeto(id: number): void
  openWindowForFolder(
    folder?: URI,
    sessionToOpen?: string,
    deepLink?: string,
    newAgentSession?: IOpenWindowNewAgentSession,
  ): Promise<void>
  /**
   * Open a workspace on behalf of the phone gateway. Unlike the normal path this
   * never steals focus: a workspace opened while every window is hidden stays
   * hidden, and an already-open (hidden) window is messaged without being shown.
   */
  openWindowForFolderInBackground(
    folder: URI,
    sessionToOpen?: string,
    deepLink?: string,
    newAgentSession?: IOpenWindowNewAgentSession,
  ): Promise<void>
  closeWindowsForRemoteAuthority(authority: string): Promise<boolean>
  captureSessionForQuit(): Promise<void>
  confirmQuit(requestingWindowId?: number, skipSessionIds?: readonly string[]): Promise<boolean>
  /** Remember which window asked to quit; consumed by before-quit. */
  prepareQuit(windowId: number): void
  /** Exempt sessions from the pending quit's running-session prompt (CLI `--quit`). */
  prepareQuitSkipSessions(sessionIds: readonly string[]): void
  /** Confirm the pending quit initiator (falling back to the focused window), then commit. */
  confirmQuitFromPendingRequest(): Promise<boolean>
  /** Whether a quit confirmation is currently in flight. */
  isQuitConfirmationPending(): boolean
  /** Renderer reports its shutdown prompt is on screen, switching the wait to user-decision mode. */
  reportShutdownPromptShown(windowId: number, promptAckId: number): void
  isQuitConfirmed(): boolean
  dispose(): void
}

interface WindowEntry {
  readonly win: BrowserWindow
  readonly workspace: WorkspaceMainService
  readonly disposables: DisposableStore
  readonly rendererLifecycle: IRendererLifecycleService
  /** Window-level remote authority (empty windows only; a workspace folder wins). */
  readonly remoteAuthority: string | undefined
  /** Show the window now, applying saved geometry/devtools on its first reveal. */
  readonly reveal: () => void
}

export interface WindowMainServiceOptions {
  readonly appServices: ApplicationServices
  readonly logService: LogMainService
  readonly e2eEnabled: boolean
  /** E2E 静默模式：窗口 showInactive 而非抢前台焦点（UNIVERSE_E2E_SHOW=1 关闭，恢复有头调试）。 */
  readonly silentE2E: boolean
  /** Extension-development host instance (--extension-development-path present). */
  readonly extensionDevelopment: boolean
  /** Delay renderer load so VS Code's Chrome debugger can attach (dev only). */
  readonly rendererDebug: boolean
  /** Absolute path to app icon (.ico on Windows). */
  readonly appIconPath?: string
  /** Absolute path to the preload script. */
  readonly preloadPath: string
  /** Absolute path to the minimal, IPC-less preload for auxiliary editor windows. */
  readonly auxiliaryPreloadPath: string
  /** electron-vite dev server URL (undefined in production). */
  readonly rendererUrl: string | undefined
  /** Resolved directory for user settings/keybindings (EnvironmentMainService.configDir). */
  readonly getConfigDir: () => string
  /** Shipped settings.json defaults forwarded to the renderer (EnvironmentMainService.configurationDefaults). */
  readonly getConfigurationDefaults: () => ConfigurationDefaults
  /** Test seam; production builds the Electron-backed guard in the constructor. */
  readonly folderOpenGuard?: IWorkspaceFolderOpenGuard
  /**
   * Tray background mode, as closures (see {@link IWindowBackgroundModeHooks}).
   * Absent until the background service is constructed; reads must stay late-bound.
   */
  readonly backgroundMode?: IWindowBackgroundModeHooks
  /**
   * Whether a window has running sessions. Used to reveal hidden windows before
   * the quit confirmation so its prompt is never parented to an invisible window.
   */
  readonly hasRunningSessions?: (windowId: number) => boolean
}

// Upper bound on the renderer's shutdown-veto round-trip. Long enough for a busy
// but healthy renderer to answer a confirm dialog; short enough that a wedged one
// can't stall quit indefinitely. On timeout the veto is released (app proceeds).
const CONFIRM_SHUTDOWN_TIMEOUT_MS = 10_000

// Once a renderer reports its confirm prompt is on screen, the remaining wait is
// the user's decision, not renderer responsiveness. This backstop only covers a
// renderer that dies after showing the prompt, so it must be long enough not to
// yank the prompt away from someone who is reading it.
const SHUTDOWN_PROMPT_DECISION_TIMEOUT_MS = 5 * 60_000

// Under WSLg (Wayland + software rendering, no /dev/dri) the compositor may never
// commit a first frame on a warm relaunch, so ready-to-show does not fire; the
// did-finish-load listener below covers that. Should both signals be lost, force-show
// after this budget rather than leave a hidden window invisible forever.
export const READY_TO_SHOW_TIMEOUT_MS = 4_000

/**
 * How long the crash dialog waits for an answer before reloading on its own. The dialog
 * is window-modal, so an unanswered one leaves the user staring at a black window: the
 * shipped crash report shows 15m21s of exactly that, because the old recovery put
 * `win.reload()` inside the promise's `.then()` and nobody ever clicked.
 *
 * Long enough that a considered click wins the race; short enough that walking away
 * recovers the window instead of losing the session.
 */
export const CRASH_RELOAD_TIMEOUT_MS = 20_000

/** Window over which crashes are counted for the storm check. */
export const CRASH_STORM_WINDOW_MS = 5 * 60_000
/**
 * Crashes within {@link CRASH_STORM_WINDOW_MS} at which auto-recovery stops. Reloading a
 * window that keeps dying re-runs the restore work that killed it, so past this point the
 * dialog waits for a person — a reload loop is harder to escape than a black window.
 */
export const CRASH_STORM_THRESHOLD = 3

export class WindowMainService implements IWindowMainService {
  private readonly _windows = new Map<number, WindowEntry>()
  private _quitting = false
  /** Set once a quit has been confirmed (renderer cleared, or a restart path
   *  already confirmed) so before-quit doesn't prompt a second time. */
  private _quitConfirmed = false
  /** Window that initiated the current quit (prepareQuit), consumed by before-quit. */
  private _pendingQuitRequesterId: number | undefined
  /** Sessions exempted from the pending quit's running-session prompt (CLI `--quit`). */
  private _pendingQuitSkipSessionIds: readonly string[] = []
  /** Single-flight quit confirmation shared by Exit, Cmd+Q and update installs. */
  private _quitConfirmation: Promise<boolean> | undefined
  /** Monotonic ids for renderer prompt acknowledgements. */
  private _nextPromptAckId = 0
  /** Prompt acknowledgements waiting for the renderer to report the modal is visible. */
  private readonly _promptAckCallbacks = new Map<
    number,
    { readonly windowId: number; onShown(): void }
  >()
  /** Window ids cleared to close — set after a confirmed close/quit so the
   *  close handler bypasses the renderer veto round-trip on the second pass. */
  private readonly _allowClose = new Set<number>()
  /** Window ids with a crash-recovery dialog currently showing, so a crash storm
   *  never stacks multiple prompts. Cleared when the dialog resolves. */
  private readonly _crashHandled = new Set<number>()
  /**
   * Most recent unexpected renderer exit per window (any render-process-gone
   * reason except clean-exit). Read back by the reloaded renderer through
   * `IWindowsService.getLastRenderCrash` so it can break crash loops (e.g. an
   * OOMing session restore). In-memory only — a real app restart resets it.
   */
  private readonly _lastRenderCrash = new Map<number, IWindowRenderCrashInfo>()
  /**
   * Crash timestamps per window, trimmed to {@link CRASH_STORM_WINDOW_MS}. A window that
   * keeps dying is not recoverable by reloading it again — each reload re-runs the very
   * restore work that killed it — so past {@link CRASH_STORM_THRESHOLD} the recovery stops
   * reloading on its own and waits for a person.
   */
  private readonly _crashTimes = new Map<number, number[]>()
  /**
   * 每窗口一份的 renderer 世代，每次主框架导航自增。由 `getRendererEpoch` 读取；值本身不
   * 透明，只有「相同与否」有意义。
   */
  private readonly _rendererEpochs = new Map<number, number>()
  /** Window id → monotonic hide order. Present means the window is hidden (not closed). */
  private readonly _hiddenSeq = new Map<number, number>()
  private _hiddenSeqCounter = 0
  private readonly _sessionStore = new WindowSessionStore(() => this._persistableWindowEntries())
  private _hasCreatedFirstWindow = false
  /** Window id that last had OS focus (or was programmatically focused). */
  private _lastFocusedWindowId: number | undefined
  /** App-singleton registry for same-origin auxiliary editor windows. */
  private readonly _auxiliaryWindows: AuxiliaryWindowsMainService

  private readonly _onDidChangeWindows = new Emitter<void>()
  readonly onDidChangeWindows: Event<void> = this._onDidChangeWindows.event
  private readonly _onDidChangeFocusedWindow = new Emitter<number>()
  readonly onDidChangeFocusedWindow: Event<number> = this._onDidChangeFocusedWindow.event
  private readonly _folderGuard: IWorkspaceFolderOpenGuard

  constructor(private readonly _opts: WindowMainServiceOptions) {
    this._folderGuard =
      _opts.folderOpenGuard ??
      new ElectronFolderOpenGuard({
        e2eEnabled: _opts.e2eEnabled,
        logger: _opts.logService.createLogger({ id: 'workspace', name: 'Workspace' }),
        getParentWindow: () => BrowserWindow.getFocusedWindow(),
      })
    this._auxiliaryWindows = new AuxiliaryWindowsMainService({
      preloadPath: _opts.auxiliaryPreloadPath,
      silentE2E: _opts.silentE2E,
      logService: _opts.logService,
      appName: localize('app.name', 'Universe Editor'),
    })
  }

  async createWindow(opts?: ICreateWindowOptions): Promise<number> {
    const {
      e2eEnabled,
      extensionDevelopment,
      rendererDebug,
      appIconPath,
      preloadPath,
      rendererUrl,
      appServices,
      logService,
    } = this._opts
    const logger = logService.createLogger({ id: 'window', name: 'Window' })
    const isFirstWindow = !this._hasCreatedFirstWindow
    this._hasCreatedFirstWindow = true

    const isMac = process.platform === 'darwin'
    const uiState = opts?.uiState
    // Encoded once per window; undefined when nothing is injected so the argv stays
    // clean (and the renderer skips registering an empty override layer).
    const configurationDefaultsArg = encodeConfigurationDefaultsArg(
      this._opts.getConfigurationDefaults(),
    )
    const windowRemoteAuthority = deriveWindowRemoteAuthority(
      opts?.workspace?.folder ?? undefined,
      opts?.remoteAuthority,
    )
    logger.info(
      `createWindow start e2e=${e2eEnabled} dev=${rendererUrl !== undefined} restoredState=${uiState !== undefined} workspace=${opts?.workspace?.folder.toString() ?? '<none>'} remoteAuthority=${windowRemoteAuthority ?? '<none>'}`,
    )
    if (this._opts.silentE2E) {
      logger.info(
        'e2e silent: window shown inactive (UNIVERSE_E2E_SHOW=1 restores foreground focus)',
      )
    }
    mark(PerfMarks.mainWillCreateWindow)

    const win = new BrowserWindow({
      width: uiState?.width ?? 1280,
      height: uiState?.height ?? 800,
      ...(uiState ? { x: uiState.x, y: uiState.y } : {}),
      show: false,
      backgroundColor: '#1e1e1e',
      title: localize('app.name', 'Universe Editor'),
      ...(appIconPath ? { icon: appIconPath } : {}),
      ...(isMac
        ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 8, y: 8 } }
        : { frame: false }),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Dev only: the shell is served from http://localhost, so a
        // universe-app:// preview image is cross-origin and Chromium blocks it
        // before it reaches our handler. Relax web security in dev to allow it.
        // Prod serves the shell on universe-app:// itself, so images are
        // same-origin and this stays on.
        ...(rendererUrl ? { webSecurity: false } : {}),
        // VSCode parity (vs/platform/windows/electron-main/windowImpl.ts):
        // Chromium background throttling is OFF for every window — a hidden
        // renderer's timers freeze and every host↔renderer RPC chain stalls
        // silently otherwise (the 2026-08 swarm-notification incident: 2.5h of
        // dropped polls while the window sat occluded). rAF already pauses on
        // hidden (visibility-governed, not throttling-governed) and the resident
        // timers are 60s-class polls, so the CPU/battery cost is negligible.
        // UNIVERSE_E2E_THROTTLE=1 opts back INTO throttling for specs that
        // explicitly verify throttled-window behavior.
        ...(process.env['UNIVERSE_E2E_THROTTLE'] ? {} : { backgroundThrottling: false }),
        additionalArguments: [
          `--ue-home-dir=${homedir()}`,
          ...(opts?.fileToOpen ? [`--ue-open-file=${opts.fileToOpen}`] : []),
          ...(opts?.sessionToOpen ? [`--ue-open-session=${opts.sessionToOpen}`] : []),
          ...(opts?.newAgentSession
            ? [`--ue-new-agent-session=${encodeURIComponent(JSON.stringify(opts.newAgentSession))}`]
            : []),
          ...(opts?.deepLink ? [`--ue-open-uri=${opts.deepLink}`] : []),
          ...(windowRemoteAuthority ? [`--ue-remote-authority=${windowRemoteAuthority}`] : []),
          ...(e2eEnabled ? [E2E_PROBE_ARGV_FLAG] : []),
          ...(extensionDevelopment ? [EXTENSION_DEVELOPMENT_ARGV_FLAG] : []),
          ...(configurationDefaultsArg !== undefined ? [configurationDefaultsArg] : []),
        ],
      },
    })

    win.webContents.setWindowOpenHandler((details) => {
      // Auxiliary editor windows: only the exact about:blank + parent-bound token
      // reserved through this window's IPC channel is admissible.
      const auxiliary = this._auxiliaryWindows.handleWindowOpen(win, details.url, details.frameName)
      if (auxiliary) return auxiliary
      if (details.url.startsWith('https://') || details.url.startsWith('http://')) {
        void shell.openExternal(details.url)
      }
      return { action: 'deny' }
    })

    // Registration only. Auxiliary windows never enter the workspace/session stacks.
    this._auxiliaryWindows.registerParent(win)
    win.webContents.on('did-create-window', (child, details) => {
      this._auxiliaryWindows.adoptCreatedWindow(win, child, details)
    })

    // reload / 崩溃重建会换掉渲染进程（pid 变），load 完成后重登记；
    // 崩溃后未 reload 前旧 pid 已死，先在 render-process-gone 里摘除。
    let roleRegistration: IDisposable | undefined
    const registerRendererRole = (): void => {
      roleRegistration?.dispose()
      roleRegistration = undefined
      roleRegistration = processRoleRegistry.register(win.webContents.getOSProcessId(), {
        role: 'window',
        label: `window-${win.id}`,
      })
    }
    registerRendererRole()
    win.webContents.on('did-finish-load', registerRendererRole)
    win.on('focus', () => this._noteFocused(win.id))

    win.webContents.on('will-navigate', (event, url) => {
      // Allow in-app navigation on the shell's own origins (file:// dev fallback,
      // http:// dev server, and the prod universe-app:// scheme); block the rest.
      if (
        !url.startsWith('file:') &&
        !url.startsWith('http:') &&
        !url.startsWith(`${APP_PROTOCOL_SCHEME}:`)
      ) {
        event.preventDefault()
      }
    })

    // Renderer freeze floor: when the renderer hangs so hard that its own
    // monitors (Event Timing / LoAF) cannot even run, Chromium flags the
    // webContents unresponsive. Log-only — Windows lock/suspend can trigger
    // false unresponsive blips, and a dialog would compound the annoyance;
    // the responsive pairing below carries the recovery duration instead.
    let unresponsiveSince: number | undefined
    win.webContents.on('unresponsive', () => {
      unresponsiveSince = Date.now()
      logger.error(`renderer unresponsive id=${win.id}`)
    })
    win.webContents.on('responsive', () => {
      const recoveredMs = unresponsiveSince === undefined ? -1 : Date.now() - unresponsiveSince
      unresponsiveSince = undefined
      logger.warn(`renderer responsive again id=${win.id} after ${recoveredMs}ms`)
    })

    // Renderer crash recovery. A dead renderer leaves the window frame drawable
    // (draggable) but blank — the content process is gone. Without this the user
    // is stuck at a black window with no way back. `clean-exit` is a normal
    // teardown (e.g. reload) and must be ignored; anything else (crashed / oom /
    // killed) opens a recovery dialog. `_crashHandled` de-bounces the dialog so
    // a crash storm never stacks multiple prompts. E2E skips the native modal —
    // it would block the driver; a crash there must fail the test, not stall it.
    win.webContents.on('render-process-gone', (_event, details) => {
      if (details.reason === 'clean-exit') return
      const now = Date.now()
      this._lastRenderCrash.set(win.id, { reason: details.reason, at: now })
      // Only crashes inside the window count — an app left running for days with an
      // occasional crash is not storming, and locking it out of auto-recovery would
      // leave the next lone crash stuck behind a dialog.
      const recentCrashes = (this._crashTimes.get(win.id) ?? []).filter(
        (at) => now - at < CRASH_STORM_WINDOW_MS,
      )
      recentCrashes.push(now)
      this._crashTimes.set(win.id, recentCrashes)
      roleRegistration?.dispose()
      roleRegistration = undefined
      const line = `render-process-gone id=${win.id} reason=${details.reason} exitCode=${details.exitCode ?? 'n/a'}`
      logger.error(line)
      appServices.errorSink.recordLocal('renderProcessGone', line, `renderer:${win.id}`)
      // The portal owner is gone; auxiliary windows cannot be repainted or migrated.
      this._auxiliaryWindows.disposeParent(win.id, 'parent-renderer-gone')
      // The renderer is dead, so its beforeunload/confirmShutdown stop() never
      // reached us — its agent and extension-host processes would otherwise
      // orphan (the host's tsserver tree keeps running too). Reclaim exactly
      // this window's local processes.
      this._reclaimWindowProcesses(appServices, win.id, 'renderer-gone')
      // Active trigger runs were started by the renderer that just died; nobody
      // will report their end. Release their queue slots now (the host stays
      // registered for the reloaded renderer).
      appServices.triggers.failActiveRunsForWindow(win.id, 'crashed')
      if (e2eEnabled) return
      if (this._crashHandled.has(win.id)) return
      this._crashHandled.add(win.id)
      if (win.isDestroyed()) return
      // The recovery dialog is window-modal; a hidden window would show it
      // nowhere and leave the renderer wedged behind an unseen prompt.
      if (this._hiddenSeq.has(win.id)) this.revealWindow(win.id)
      const storming = recentCrashes.length >= CRASH_STORM_THRESHOLD
      // One action per crash, whichever arrives first — the dialog answer or the
      // auto-reload deadline. Without this, a user who clicks at the 20s mark would
      // both reload and close.
      let settled = false
      let reloadTimer: ReturnType<typeof setTimeout> | undefined
      if (!storming) {
        reloadTimer = setTimeout(() => {
          reloadTimer = undefined
          if (settled || win.isDestroyed()) return
          settled = true
          this._crashHandled.delete(win.id)
          logger.warn(`crash reload id=${win.id} reason=dialog-timeout`)
          win.reload()
        }, CRASH_RELOAD_TIMEOUT_MS)
      }
      void dialog
        .showMessageBox(win, {
          type: 'error',
          buttons: [localize('crash.reload', 'Reload'), localize('crash.close', 'Close Window')],
          defaultId: 0,
          cancelId: 1,
          title: localize('crash.title', 'The editor window has crashed'),
          message: localize('crash.title', 'The editor window has crashed'),
          detail: storming
            ? localize(
                'crash.detail.storm',
                'The renderer process exited unexpectedly ({reason}), {count} times in the last few minutes. Reloading automatically is paused — the window will not recover on its own until you choose.',
                { reason: details.reason, count: recentCrashes.length },
              )
            : localize(
                'crash.detail',
                'The renderer process exited unexpectedly ({reason}). Reloading restores the window; any ongoing tasks may have been interrupted.',
                { reason: details.reason },
              ),
        })
        .then((result) => {
          this._crashHandled.delete(win.id)
          if (reloadTimer !== undefined) clearTimeout(reloadTimer)
          if (settled) return
          settled = true
          if (win.isDestroyed()) return
          if (result.response === 0) {
            logger.info(`crash reload id=${win.id}`)
            win.reload()
          } else {
            logger.info(`crash close id=${win.id}`)
            this._allowClose.add(win.id)
            win.close()
          }
        })
        .catch((err: unknown) => {
          this._crashHandled.delete(win.id)
          if (reloadTimer !== undefined) clearTimeout(reloadTimer)
          if (settled || win.isDestroyed()) return
          settled = true
          // A storm is exactly the case where reloading re-runs the restore work that
          // keeps killing the renderer, so a dialog that failed to open must not become
          // a back door into that loop. The black window is the lesser evil here: the
          // abnormal-exit counter offers "skip restore" on the next start.
          if (storming) {
            logger.error(`crash dialog failed during a storm id=${win.id} err=${String(err)}`)
            return
          }
          // Otherwise the dialog failed (a destroyed window, typically), so no answer is
          // coming and no deadline is armed — recover directly rather than leave the
          // black window in place.
          logger.warn(`crash reload id=${win.id} reason=dialog-error err=${String(err)}`)
          win.reload()
        })
    })

    // A main-frame reload re-hydrates the renderer, which resumes sessions and
    // spawns fresh agents; the old frame's agents would otherwise orphan (no
    // confirmShutdown runs on reload). Reclaim on main-frame navigation only —
    // subframe loads and same-document navigations keep their agents. The FIRST
    // navigation is the window's initial load: there is no previous renderer to
    // reclaim, and tearing the parent registration down here would make every
    // auxiliary-window request look like it came from a closed parent.
    let rendererLoadedOnce = false
    win.webContents.on('did-finish-load', () => {
      rendererLoadedOnce = true
    })
    win.webContents.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument || !rendererLoadedOnce) return
      // 先做这一件：这个窗口原来的 renderer 正在被替换，绑在它上面的东西（堆快照轮次）
      // 必须现在结束，而不是等下一个可能永远不来的样本。
      this._rendererEpochs.set(win.id, this.getRendererEpoch(win.id) + 1)
      // A main-frame reload replaces the renderer that owns every portal; the child
      // documents cannot survive it.
      this._auxiliaryWindows.disposeParent(win.id, 'parent-reload')
      appServices.diagnostics.invalidateWindowRenderer(win.id, 'window-reloaded')
      this._reclaimWindowProcesses(appServices, win.id, 'window-reloaded')
      // A reload replaces the renderer that owns every active trigger run; it
      // never reports their end, so fail them here. The host registration stays:
      // the reloaded renderer serves the same reverse channel.
      appServices.triggers.failActiveRunsForWindow(win.id, 'reloaded')
    })

    // Assigned after loadURL below; read by showWindow's cleanup. Declaration
    // must precede showWindow's closure even though assignment happens later.
    let readyToShowTimer: ReturnType<typeof setTimeout> | undefined = undefined
    // Hidden-created windows (background mode) never show on their own; the
    // three readiness signals would otherwise pop the window into the foreground.
    const allowShow = opts?.hidden !== true
    let shown = false
    const applyInitialShowState = (): void => {
      if (uiState) applyWindowState(win, uiState)
      if (opts?.devToolsOpen) win.webContents.openDevTools()
      mark(PerfMarks.mainDidShowWindow)
    }
    const showNow = (): void => {
      if (this._opts.silentE2E) win.showInactive()
      else win.show()
    }
    const showWindow = (reason: 'ready' | 'load' | 'timeout'): void => {
      if (!allowShow || shown || win.isDestroyed()) return
      shown = true
      if (readyToShowTimer !== undefined) clearTimeout(readyToShowTimer)
      applyInitialShowState()
      showNow()
      logger.info(`readyToShow id=${win.id} reason=${reason} silent=${this._opts.silentE2E}`)
    }
    const reveal = (): void => {
      if (win.isDestroyed()) return
      if (!shown) {
        shown = true
        if (readyToShowTimer !== undefined) clearTimeout(readyToShowTimer)
        applyInitialShowState()
      }
      showNow()
      logger.info(`reveal id=${win.id} hidden=${this._hiddenSeq.has(win.id)}`)
    }
    win.once('ready-to-show', () => showWindow('ready'))
    // did-finish-load fires on the main frame's onload without waiting for the
    // compositor's first-frame commit — the reliable readiness signal under WSLg,
    // where ready-to-show can be lost even though the renderer finished ~1s in.
    win.webContents.once('did-finish-load', () => showWindow('load'))

    // Per-window services — each window gets its own workspace stack so opening
    // a folder in one window does not affect the others. GLOBAL state (state.json,
    // recent list) stays shared via the app-singleton backends.
    const { disposables, workspace, windowStorage, sessionChangesStore, rendererLifecycle } =
      await createWindowScopedServices({
        win,
        appServices,
        logService,
        configDir: this._opts.getConfigDir(),
        isFirstWindow,
        ...(opts?.workspace !== undefined ? { restoreWorkspace: opts.workspace } : {}),
        folderGuard: this._folderGuard,
        windowsServiceHost: this,
        auxiliaryWindows: this._auxiliaryWindows,
        callbacks: {
          createEmptyWindow: (options) => {
            void this.createWindow(
              options?.remoteAuthority ? { remoteAuthority: options.remoteAuthority } : {},
            )
          },
          getRendererLifecycle: (windowId) => this._windows.get(windowId)?.rendererLifecycle,
          focusWindow: (windowId) => this.focusWindow(windowId),
          focusWindowForWorkspace: (workspaceId) => this._focusWindowForWorkspace(workspaceId),
        },
      })

    // Persist the session whenever this window's workspace or geometry changes.
    disposables.add(
      workspace.onDidChangeWorkspace(() => {
        this._scheduleSessionPersist()
        this._onDidChangeWindows.fire()
      }),
    )
    disposables.add(trackWindowState(win, () => this._scheduleSessionPersist()))
    disposables.add(observeDevToolsState(win, () => this._scheduleSessionPersist()))

    const entry: WindowEntry = {
      win,
      workspace,
      disposables,
      rendererLifecycle,
      remoteAuthority: windowRemoteAuthority,
      reveal,
    }
    this._windows.set(win.id, entry)
    if (opts?.hidden === true) {
      this._hiddenSeq.set(win.id, ++this._hiddenSeqCounter)
    }
    logger.info(`createWindow created id=${win.id} hidden=${opts?.hidden === true}`)
    this._scheduleSessionPersist()
    this._onDidChangeWindows.fire()

    // Closing a window: unless already cleared (single close confirmed, or quit
    // confirmed upstream in before-quit), ask the renderer first so running
    // sessions can be guarded. The renderer being unreachable must never wedge
    // the close — default to proceeding.
    win.on('close', (e) => {
      if (this._allowClose.has(win.id)) {
        // Cleared: flush pending workspace writes before teardown, otherwise
        // debounced persistence (e.g. editor-group state) can be lost on close.
        const tasks: Promise<void>[] = [windowStorage.flush(), sessionChangesStore.flushAll()]
        // Capture this window's FINAL geometry into the session now, while it is
        // still live and registered. `close` is the last synchronous moment the
        // window's bounds/fullscreen state are readable (captureWindowState fails
        // once destroyed). Without this, closing the last window loses its final
        // fullscreen/maximized state: the trackWindowState debounce is cancelled
        // by dispose() below, the closed handler skips persist at size 0, and
        // captureSessionForQuit is likewise a no-op — so the restore list keeps a
        // stale pre-fullscreen snapshot. The synchronous capture inside
        // _persistSessionNow runs before the window is torn down; only the write
        // is async. Skip while quitting: captureSessionForQuit already snapshotted
        // the full window set, and per-window persist here could race the closed
        // handlers into shrinking that list.
        if (!this._quitting) tasks.push(this._persistSessionNow())
        // Dispose the per-window resources SYNCHRONOUSLY. Deferring this behind
        // the flush/persist promise chain loses the race on quit: `closed` removes
        // the entry from `_windows` immediately, so will-quit's dispose() finds it
        // gone, and process.exit fires before the `.finally` runs — leaking every
        // per-window Disposable. Flushing reads only already-captured in-memory
        // state, so it stays correct after dispose().
        // The renderer already ran its shutdown transaction (moving protected editors
        // back), so the child documents can be destroyed without another veto round-trip.
        this._auxiliaryWindows.disposeParent(win.id, 'parent-close')
        void Promise.all(tasks)
        disposables.dispose()
        return
      }
      if (this._quitConfirmation !== undefined) {
        // A quit decision is in flight; the window set is an input to it, so a
        // close here would either change the snapshot or start a second prompt.
        e.preventDefault()
        return
      }
      // Background mode: X hides instead of closing, so the renderer, its
      // sessions and the phone gateway stay alive. Quit paths are excluded —
      // _allowClose above and _quitting below must still tear the window down.
      if (!this._quitting && this._opts.backgroundMode?.shouldHideOnClose() === true) {
        e.preventDefault()
        this.hideWindow(win.id)
        this._opts.backgroundMode.onWindowHiddenByUser?.(win.id)
        return
      }
      e.preventDefault()
      void this._confirmAndClose(entry)
    })
    win.on('closed', () => {
      roleRegistration?.dispose()
      this._auxiliaryWindows.disposeParent(win.id, 'parent-closed')
      this._windows.delete(win.id)
      this._hiddenSeq.delete(win.id)
      this._allowClose.delete(win.id)
      this._crashHandled.delete(win.id)
      this._lastRenderCrash.delete(win.id)
      this._crashTimes.delete(win.id)
      this._rendererEpochs.delete(win.id)
      // 趁状态还读得到，先结束这个窗口的堆快照轮次：已经没人会读它了，而还在跑的抓取属于
      // 一个正在被拆掉的进程。
      appServices.diagnostics.invalidateWindowRenderer(win.id, 'window-closed')
      // A normal close never disposes the renderer's services, and its
      // beforeunload `stop` is best-effort — routinely lost when the frame tears
      // down first. The reclaim also retires the window id: a `start` still in
      // flight registers after the reclaim and is rejected by the lifecycle
      // registry, so it stops itself. Without this backstop every closed window
      // leaks its extension host (plus tsserver) until the app quits.
      this._reclaimWindowProcesses(appServices, win.id, 'window-closed')
      // The top window fell to the fallback chain; let pending consumers re-check.
      if (this._lastFocusedWindowId === win.id) {
        this._lastFocusedWindowId = undefined
        const next = this.getFocusedWindowId()
        if (next !== null) this._onDidChangeFocusedWindow.fire(next)
      }
      this._opts.appServices.sessionSwitcher.unregisterWindow(win.id)
      this._opts.appServices.mobileGateway.unregisterWindowBridge(win.id)
      this._opts.appServices.triggers.unregisterWindowHost(win.id)
      logger.info(`closed id=${win.id}`)
      this._onDidChangeWindows.fire()
      // Persist the remaining windows when the user closes one of several. When
      // the LAST window is closed (size 0) we skip, so the session still holds
      // that window for restore. Skip entirely while quitting — captureSessionForQuit
      // already snapshotted the full set.
      if (!this._quitting && this._windows.size > 0) void this._persistSessionNow()
    })

    if (rendererUrl) {
      if (rendererDebug) {
        // Give VS Code's Chrome debugger time to attach to the BrowserWindow at about:blank
        // before the renderer URL loads. Without this delay, main.tsx executes before the
        // debugger can register breakpoints, making startup breakpoints unreachable.
        logger.info(`VSCODE_RENDERER_DEBUG: waiting 3s for Chrome debugger to attach`)
        await new Promise<void>((resolve) => setTimeout(resolve, 3000))
      }
      logger.info(`loadURL id=${win.id} url=${rendererUrl}`)
      void win.loadURL(rendererUrl).catch((err) => {
        logger.error(`loadURL failed id=${win.id}`, err)
      })
    } else {
      // Prod: serve the shell over the custom app scheme (not file://) so the page
      // shares an origin with universe-app://resource/... — a file:// page cannot
      // load a different custom scheme, which is what markdown-preview images need.
      logger.info(`loadURL id=${win.id} url=${APP_SHELL_URL}`)
      void win.loadURL(APP_SHELL_URL).catch((err) => {
        logger.error(`loadURL(app shell) failed id=${win.id}`, err)
      })
    }

    // Started after loadURL (not at the once() registrations above) so the budget
    // measures only first-paint, not the createWindowScopedServices await nor the
    // dev-only 3s debugger wait.
    readyToShowTimer = setTimeout(() => {
      if (!allowShow || shown || win.isDestroyed()) return
      logger.warn(
        `ready-to-show timeout id=${win.id} after ${READY_TO_SHOW_TIMEOUT_MS}ms; forcing show`,
      )
      showWindow('timeout')
    }, READY_TO_SHOW_TIMEOUT_MS)
    disposables.add({ dispose: () => clearTimeout(readyToShowTimer) })

    return win.id
  }

  /**
   * Restore a previously persisted session. Opens one window per entry (skipping
   * duplicate workspaces defensively). An empty list opens a single empty window.
   * When `fileToOpen` is given, it is routed to whichever window's workspace
   * contains the file; if none match, the first window receives it.
   */
  async restoreSession(list: readonly IRestoreWindow[], fileToOpen?: string): Promise<void> {
    if (list.length === 0) {
      await this.createWindow(fileToOpen ? { fileToOpen } : {})
      return
    }

    // The file (if any) is routed to the first window whose workspace contains it.
    const fileUri = fileToOpen ? URI.file(fileToOpen) : undefined

    const seen = new Set<string>()
    let fileAssigned = false
    let isFirst = true

    for (const entry of list) {
      const id = entry.workspace ? workspaceIdFromUri(entry.workspace.folder.toString()) : null
      if (id !== null) {
        if (seen.has(id)) continue
        seen.add(id)
      }

      // Decide whether to route the file to this window.
      let windowFileToOpen: string | undefined
      if (fileToOpen && !fileAssigned) {
        if (fileUri && entry.workspace) {
          if (
            isEqualOrParentResource(
              fileUri,
              entry.workspace.folder,
              normalizePlatform(process.platform),
            )
          ) {
            windowFileToOpen = fileToOpen
            fileAssigned = true
          }
        }
        // Fallback: assign to the first window if no workspace matched yet.
        if (!windowFileToOpen && isFirst) {
          windowFileToOpen = fileToOpen
          fileAssigned = true
        }
      }

      await this.createWindow({
        workspace: entry.workspace,
        ...(entry.uiState ? { uiState: entry.uiState } : {}),
        devToolsOpen: entry.devToolsOpen,
        ...(windowFileToOpen ? { fileToOpen: windowFileToOpen } : {}),
        ...(entry.remoteAuthority ? { remoteAuthority: entry.remoteAuthority } : {}),
      })
      isFirst = false
    }
  }

  focusWindow(id: number): void {
    const entry = this._windows.get(id)
    if (entry && !entry.win.isDestroyed()) {
      this._noteFocused(id)
      // focus() on a minimized window is a no-op on Windows; restore first so
      // "reveal this editor" can bring a minimized workspace window back.
      const minimized = entry.win.isMinimized()
      if (minimized) entry.win.restore()
      if (this._hiddenSeq.has(id)) {
        this.revealWindow(id)
        if (!this._opts.silentE2E) entry.win.focus()
      } else if (this._opts.silentE2E) entry.win.showInactive()
      else if (typeof entry.win.isFocused !== 'function' || minimized || !entry.win.isFocused()) {
        entry.win.focus()
      }
      this._opts.logService.createLogger({ id: 'window', name: 'Window' }).debug(`focus id=${id}`)
    }
  }

  /**
   * Reclaim this window's local child processes. A renderer crash or reload
   * never runs the renderer's own stop, and a normal close loses its
   * beforeunload stop when the frame tears down first — without this backstop
   * each path leaks an extension host (plus tsserver) until the app quits.
   *
   * The OS-level registry owns the actual reclaim (graceful stop first, then the
   * Job Object / process-group kill of the whole tree); MCP connections are only
   * released logically first so their idle timers and window index are cleaned.
   */
  private _reclaimWindowProcesses(
    appServices: ApplicationServices,
    windowId: number,
    reason: 'renderer-gone' | 'window-reloaded' | 'window-closed',
  ): void {
    const logger = this._opts.logService.createLogger({ id: 'window', name: 'Window' })
    void Promise.allSettled([
      appServices.mcpClient.stopAllForWindow(windowId),
      processLifecycle.reclaimOwner(windowOwner(windowId), {
        reason,
        // Only a closed window is gone for good; a reloaded renderer reuses the id.
        retire: reason === 'window-closed',
      }),
    ]).then((results) => {
      const errors = results.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []))
      if (errors.length === 0) return
      logger.warn(
        `reclaim windowId=${windowId} reason=${reason} failed=${errors.length}: ${errors.join(' | ')}`,
      )
    })
  }

  private _noteFocused(id: number): void {
    if (this._lastFocusedWindowId === id) return
    this._lastFocusedWindowId = id
    this._onDidChangeFocusedWindow.fire(id)
  }

  getFocusedWindowId(): number | null {
    const focused = BrowserWindow.getFocusedWindow()
    if (focused && !focused.isDestroyed()) {
      if (this._windows.has(focused.id) && !this._hiddenSeq.has(focused.id)) return focused.id
      // An auxiliary window shares the parent renderer's services; map it back
      // to the workspace window that owns it. A hidden parent owns no visible UI.
      const parent = this._auxiliaryWindows.getParentWindowId(focused.id)
      if (parent !== undefined && this._windows.has(parent) && !this._hiddenSeq.has(parent)) {
        return parent
      }
    }
    if (
      this._lastFocusedWindowId !== undefined &&
      this._windows.has(this._lastFocusedWindowId) &&
      !this._hiddenSeq.has(this._lastFocusedWindowId)
    ) {
      return this._lastFocusedWindowId
    }
    const first = this._nextVisibleWindowId()
    return first === undefined ? null : first
  }

  /** First live, non-hidden window id (insertion order). */
  private _nextVisibleWindowId(excludeId?: number): number | undefined {
    for (const [id, entry] of this._windows) {
      if (id === excludeId) continue
      if (entry.win.isDestroyed() || this._hiddenSeq.has(id)) continue
      return id
    }
    return undefined
  }

  getWindowById(id: number): BrowserWindow | undefined {
    return this._windows.get(id)?.win
  }

  getWindows(): ReadonlyArray<BrowserWindow> {
    return Array.from(this._windows.values()).map((e) => e.win)
  }

  getRendererEpoch(windowId: number): number {
    return this._rendererEpochs.get(windowId) ?? 0
  }

  getOpenWindowInfos(): IOpenWindowInfo[] {
    const infos: IOpenWindowInfo[] = []
    for (const entry of this._windows.values()) {
      const { win, workspace } = entry
      if (win.isDestroyed()) continue
      const current = workspace.current
      const remoteAuthority = this._effectiveRemoteAuthority(entry)
      infos.push({
        id: win.id,
        folder: current ? current.folder.toJSON() : null,
        name: current ? current.name : null,
        ...(remoteAuthority !== undefined ? { remoteAuthority } : {}),
      })
    }
    return infos
  }

  hideWindow(id: number): void {
    const entry = this._windows.get(id)
    if (!entry || entry.win.isDestroyed() || this._hiddenSeq.has(id)) return
    this._hiddenSeq.set(id, ++this._hiddenSeqCounter)
    if (this._lastFocusedWindowId === id) {
      const next = this._nextVisibleWindowId()
      this._lastFocusedWindowId = next
      if (next !== undefined) this._onDidChangeFocusedWindow.fire(next)
    }
    this._auxiliaryWindows.hideForParent(id)
    entry.win.hide()
    this._scheduleSessionPersist()
    this._opts.logService
      .createLogger({ id: 'window', name: 'Window' })
      .info(`hide id=${id} hiddenWindows=${this._hiddenSeq.size}`)
  }

  revealWindow(id: number): void {
    const entry = this._windows.get(id)
    if (!entry || entry.win.isDestroyed()) return
    const wasHidden = this._hiddenSeq.delete(id)
    if (!wasHidden) return
    this._auxiliaryWindows.showForParent(id)
    entry.reveal()
    this._noteFocused(id)
    this._scheduleSessionPersist()
    this._opts.logService
      .createLogger({ id: 'window', name: 'Window' })
      .info(`reveal id=${id} hiddenWindows=${this._hiddenSeq.size}`)
  }

  isWindowHidden(id: number): boolean {
    const entry = this._windows.get(id)
    return entry !== undefined && !entry.win.isDestroyed() && this._hiddenSeq.has(id)
  }

  getHiddenWindowInfos(): readonly IHiddenWindowInfo[] {
    const infos: IHiddenWindowInfo[] = []
    for (const [id, entry] of this._windows) {
      if (entry.win.isDestroyed()) continue
      const hiddenSeq = this._hiddenSeq.get(id)
      if (hiddenSeq === undefined) continue
      infos.push({
        id,
        name:
          entry.workspace.current?.name ?? localize('background.untitledWindow', 'Untitled Window'),
        hiddenSeq,
      })
    }
    return infos.sort((a, b) => a.hiddenSeq - b.hiddenSeq)
  }

  getVisibleWindowCount(): number {
    let count = 0
    for (const [id, entry] of this._windows) {
      if (!entry.win.isDestroyed() && !this._hiddenSeq.has(id)) count++
    }
    return count
  }

  getWindowCount(): number {
    let count = 0
    for (const entry of this._windows.values()) {
      if (!entry.win.isDestroyed()) count++
    }
    return count
  }

  revealAllHiddenWindows(): void {
    for (const id of [...this._hiddenSeq.keys()]) this.revealWindow(id)
  }

  closeWindowWithoutVeto(id: number): void {
    if (this._quitting || this._quitConfirmation !== undefined) return
    const entry = this._windows.get(id)
    if (!entry || entry.win.isDestroyed()) return
    this._allowClose.add(id)
    entry.win.close()
    this._opts.logService.createLogger({ id: 'window', name: 'Window' }).info(`close id=${id}`)
  }

  getLastRenderCrash(windowId: number): IWindowRenderCrashInfo | null {
    return this._lastRenderCrash.get(windowId) ?? null
  }

  /**
   * Open a window for `folder`. When omitted, prompt with a native folder picker
   * first. If the folder is already open in some window, focus it instead of
   * creating a duplicate (single-writer-per-workspace constraint).
   *
   * `sessionToOpen` (optional) is an ACP session id the window should resume once
   * it is up: passed via argv to a freshly created window, or pushed over the
   * `ue:open-session` IPC channel when an existing window is focused instead.
   *
   * `deepLink` (optional) is an opener-target string the window should open once
   * it is up: passed via argv to a freshly created window, or pushed over the
   * `ue:open-uri` IPC channel when an existing window is focused instead. Used by
   * agent deep links, which must land in the workspace matching their `cwd`.
   *
   * `newAgentSession` (optional) asks the target window to CREATE a session once
   * it is up: passed via argv to a freshly created window, or pushed over the
   * `ue:new-agent-session` IPC channel when an already-open window is focused.
   * The exact-workspace match is tried first; a window already rooted at one of
   * the cwd's ancestors is used next (a nested-folder session stays live in the
   * window that owns its workspace instead of opening a duplicate one).
   */
  async openWindowForFolder(
    folder?: URI,
    sessionToOpen?: string,
    deepLink?: string,
    newAgentSession?: IOpenWindowNewAgentSession,
  ): Promise<void> {
    await this._openWindowForFolder(folder, sessionToOpen, deepLink, newAgentSession, {
      background: false,
    })
  }

  async openWindowForFolderInBackground(
    folder: URI,
    sessionToOpen?: string,
    deepLink?: string,
    newAgentSession?: IOpenWindowNewAgentSession,
  ): Promise<void> {
    await this._openWindowForFolder(folder, sessionToOpen, deepLink, newAgentSession, {
      background: true,
    })
  }

  private async _openWindowForFolder(
    folder: URI | undefined,
    sessionToOpen: string | undefined,
    deepLink: string | undefined,
    newAgentSession: IOpenWindowNewAgentSession | undefined,
    placement: { readonly background: boolean },
  ): Promise<void> {
    const logger = this._opts.logService.createLogger({ id: 'window', name: 'Window' })
    const background = placement.background && this._opts.backgroundMode?.isActive() === true
    let resolved = folder ?? null
    if (!resolved) {
      const parent = BrowserWindow.getFocusedWindow()
      const result = parent
        ? await dialog.showOpenDialog(parent, { properties: ['openDirectory'] })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] })
      const picked = result.canceled ? undefined : result.filePaths[0]
      if (!picked) return
      resolved = URI.file(picked)
    }
    resolved = canonicalizeWorkspaceFolderUri(resolved)
    if (resolved.scheme === 'file') {
      const failure = await this._folderGuard.probe(resolved)
      if (failure) {
        await handleFolderOpenFailure({
          action: 'openWindowForFolder',
          folder: resolved,
          failure,
          guard: this._folderGuard,
          recents: this._opts.appServices.recentWorkspaces,
          logger,
        })
        return
      }
    }
    const workspace: IWorkspace = {
      folder: resolved,
      name: basename(resolved.fsPath) || resolved.fsPath,
    }
    const workspaceId = workspaceIdFromUri(workspace.folder.toString())
    const existing = this._findWindowForWorkspace(workspaceId)
    if (existing) {
      if (!existing.win.isDestroyed()) {
        // A phone-opened workspace must not surface a window the user hid.
        if (!background || !this._hiddenSeq.has(existing.win.id)) {
          this.focusWindow(existing.win.id)
        }
        if (sessionToOpen) existing.win.webContents.send('ue:open-session', sessionToOpen)
        if (newAgentSession) {
          existing.win.webContents.send('ue:new-agent-session', newAgentSession)
        }
        if (deepLink) existing.win.webContents.send('ue:open-uri', deepLink)
        await this._opts.appServices.recentWorkspaces.add(workspace)
      }
      return
    }
    // The cwd may live under another window's workspace (a nested-folder
    // session): focus that window and create the session there instead of
    // opening a second workspace for the subdirectory. Deliberately gated on
    // newAgentSession only — the other callers keep the exact-workspace rule.
    if (newAgentSession) {
      const ancestor = this._findWindowForAncestorWorkspace(resolved)
      if (ancestor && !ancestor.win.isDestroyed()) {
        if (!background || !this._hiddenSeq.has(ancestor.win.id)) {
          this.focusWindow(ancestor.win.id)
        }
        ancestor.win.webContents.send('ue:new-agent-session', newAgentSession)
        await this._opts.appServices.recentWorkspaces.add(workspace)
        return
      }
    }
    // WorkspaceMainService.restoreCurrent() (invoked by createWindow below) bumps
    // the shared recent list itself, so no need to add() again here.
    // Restore the geometry this workspace was last seen at, so reopening a closed
    // folder returns to where the user left it (falls back to default if none).
    const hiddenCreate = background && this.getVisibleWindowCount() === 0
    if (hiddenCreate) {
      logger.info(
        `openWindowForFolderInBackground creating hidden window folder=${resolved.toString()}`,
      )
    }
    const uiState = await loadWorkspaceGeometry(getDefaultStorage(), workspaceId)
    await this.createWindow({
      workspace,
      ...(hiddenCreate ? { hidden: true } : {}),
      ...(uiState ? { uiState } : {}),
      ...(sessionToOpen ? { sessionToOpen } : {}),
      ...(newAgentSession ? { newAgentSession } : {}),
      ...(deepLink ? { deepLink } : {}),
    })
  }

  /**
   * Close every window scoped to `authority` (remote workspaces plus empty
   * remote-scoped windows) after running each window's renderer shutdown veto
   * chain (running-session guard, same as a local window close). A single veto
   * aborts the whole batch — no window is closed and false is returned. When
   * the batch covers every live window, a fresh local empty window is opened
   * FIRST so the app never passes through window-all-closed (which quits on
   * win32/linux).
   */
  async closeWindowsForRemoteAuthority(authority: string): Promise<boolean> {
    const logger = this._opts.logService.createLogger({ id: 'window', name: 'Window' })
    const normalized = normalizeRemoteAuthority(authority)
    const related = [...this._windows.values()].filter(
      (entry) => !entry.win.isDestroyed() && this._effectiveRemoteAuthority(entry) === normalized,
    )
    if (related.length === 0) return true
    logger.info(
      `closeWindowsForRemoteAuthority authority=${normalized} windows=[${related.map((e) => e.win.id).join(',')}]`,
    )
    // The shutdown veto prompts are window-modal; hidden windows must be visible
    // before asking (and the user should see which windows are about to close).
    for (const entry of related) {
      if (this._hiddenSeq.has(entry.win.id)) this.revealWindow(entry.win.id)
    }
    for (const entry of related) {
      const proceed = await this._canProceed(
        entry.win.id,
        entry.rendererLifecycle,
        ShutdownReason.CloseWindow,
      )
      if (!proceed) {
        logger.info(`closeWindowsForRemoteAuthority vetoed by window id=${entry.win.id}`)
        return false
      }
    }
    const liveCount = [...this._windows.values()].filter((e) => !e.win.isDestroyed()).length
    if (related.length >= liveCount && this._opts.backgroundMode?.shouldHideOnClose() !== true) {
      logger.info(
        'closeWindowsForRemoteAuthority would close every window; opening an empty local window first',
      )
      await this.createWindow({})
    }
    for (const entry of related) {
      this._allowClose.add(entry.win.id)
      if (!entry.win.isDestroyed()) entry.win.close()
    }
    return true
  }

  /**
   * The remote authority a window is currently scoped to: its workspace folder
   * wins (a window that switched to a local folder is no longer remote-scoped);
   * an empty window falls back to the authority it was created with.
   */
  private _effectiveRemoteAuthority(entry: WindowEntry): string | undefined {
    return deriveWindowRemoteAuthority(entry.workspace.current?.folder, entry.remoteAuthority)
  }

  /**
   * Snapshot the full session right before the app quits, before windows start
   * closing (which would otherwise shrink the persisted list). Awaits the write
   * so the caller in before-quit can guarantee durability before app.quit().
   */
  async captureSessionForQuit(): Promise<void> {
    this._quitting = true
    if (this._windows.size > 0) await this._persistSessionNow()
  }

  /**
   * Ask the renderer whether the app may quit. The initiating window owns the
   * one application-wide running-session prompt; every other window is only
   * asked about its own non-session vetos. A single veto aborts the quit. On
   * success, marks every window as cleared so their close handlers bypass the
   * per-window confirm.
   */
  confirmQuit(
    requestingWindowId?: number,
    skipSessionIds: readonly string[] = [],
  ): Promise<boolean> {
    if (this._quitConfirmed) return Promise.resolve(true)
    if (this._quitConfirmation !== undefined) return this._quitConfirmation
    // A direct caller (update install) owns this confirmation; drop a stale
    // Exit requester so it cannot leak into a later before-quit.
    this._pendingQuitRequesterId = undefined
    const run = this._confirmQuit(requestingWindowId, skipSessionIds)
    this._quitConfirmation = run
    void run.then(
      () => this._clearQuitConfirmation(run),
      () => this._clearQuitConfirmation(run),
    )
    return run
  }

  /** Remember which window asked to quit; consumed by before-quit. */
  prepareQuit(windowId: number): void {
    if (!this._quitConfirmed && this._quitConfirmation === undefined) {
      this._pendingQuitRequesterId = windowId
    }
  }

  /** Exempt sessions from the pending quit's running-session prompt (CLI `--quit`). */
  prepareQuitSkipSessions(sessionIds: readonly string[]): void {
    if (!this._quitConfirmed && this._quitConfirmation === undefined) {
      this._pendingQuitSkipSessionIds = sessionIds
    }
  }

  confirmQuitFromPendingRequest(): Promise<boolean> {
    const requester = this._pendingQuitRequesterId
    const skipSessionIds = this._pendingQuitSkipSessionIds
    this._pendingQuitRequesterId = undefined
    this._pendingQuitSkipSessionIds = []
    return this.confirmQuit(requester, skipSessionIds)
  }

  isQuitConfirmationPending(): boolean {
    return this._quitConfirmation !== undefined
  }

  /** Switch the pending confirmation for `windowId` into user-decision mode. */
  reportShutdownPromptShown(windowId: number, promptAckId: number): void {
    const entry = this._promptAckCallbacks.get(promptAckId)
    if (!entry || entry.windowId !== windowId) return
    entry.onShown()
  }

  private _clearQuitConfirmation(run: Promise<boolean>): void {
    if (this._quitConfirmation === run) this._quitConfirmation = undefined
  }

  private async _confirmQuit(
    requestingWindowId?: number,
    skipSessionIds: readonly string[] = [],
  ): Promise<boolean> {
    const requester = this._resolveQuitRequester(requestingWindowId)
    if (!requester) {
      this.markQuitConfirmed()
      return true
    }

    // A hidden window cannot show the shutdown prompt (and a hidden window with
    // running sessions deserves a visible decision). Temporarily show it without
    // touching _hiddenSeq: a vetoed quit must hide it again, and the session
    // snapshot must still treat it as hidden.
    const prompted = this._revealHiddenForQuitPrompt(requester.win.id)
    const restorePrompted = (): void => this._hideAfterQuitPrompt(prompted)

    const sessions = await this._opts.appServices.sessionSwitcher.getAllSessions()
    if (requester.win.isDestroyed()) {
      restorePrompted()
      return this._resolveQuitAfterRequesterGone()
    }
    const runningSessions = summarizeRunningSessionsForPrompt(
      sessions,
      requester.win.id,
      skipSessionIds,
    )
    const shutdownContext: ShutdownConfirmationContext =
      skipSessionIds.length > 0 ? { runningSessions, skipSessionIds } : { runningSessions }
    const otherSessionCount = runningSessions.otherWindows.reduce((n, w) => n + w.count, 0)
    this._opts.logService
      .createLogger({ id: 'window', name: 'Window' })
      .info(
        `confirmQuit requester=${requester.win.id} ownSessions=${runningSessions.promptWindowCount} ` +
          `otherWindows=${runningSessions.otherWindows.length} otherSessions=${otherSessionCount}`,
      )

    if (
      !(await this._canProceed(
        requester.win.id,
        requester.rendererLifecycle,
        ShutdownReason.Quit,
        shutdownContext,
      ))
    ) {
      restorePrompted()
      return false
    }
    // The requester owned the application-wide decision; if it vanished while
    // the user was deciding, do not commit on its behalf.
    if (requester.win.isDestroyed()) {
      restorePrompted()
      return this._resolveQuitAfterRequesterGone()
    }

    for (const [windowId, { win, rendererLifecycle }] of this._windows) {
      if (windowId === requester.win.id || win.isDestroyed()) continue
      if (
        !(await this._canProceed(windowId, rendererLifecycle, ShutdownReason.Quit, {
          skipRunningSessionPrompt: true,
        }))
      ) {
        restorePrompted()
        return false
      }
    }
    this.markQuitConfirmed()
    return true
  }

  /**
   * Show hidden windows that must be visible for the quit confirmation: the
   * requester itself, plus any hidden window with running sessions. The windows
   * stay in `_hiddenSeq`, so persistence and a later veto both still see them as
   * hidden (only `_hideAfterQuitPrompt` masks their temporary visibility).
   */
  private _revealHiddenForQuitPrompt(requesterId: number): WindowEntry[] {
    const logger = this._opts.logService.createLogger({ id: 'window', name: 'Window' })
    const revealed: WindowEntry[] = []
    for (const [id, entry] of this._windows) {
      if (entry.win.isDestroyed() || !this._hiddenSeq.has(id)) continue
      if (id !== requesterId && this._opts.hasRunningSessions?.(id) !== true) continue
      entry.reveal()
      revealed.push(entry)
      logger.info(`quit prompt show hidden id=${id} requester=${id === requesterId}`)
    }
    return revealed
  }

  private _hideAfterQuitPrompt(entries: readonly WindowEntry[]): void {
    for (const entry of entries) {
      if (entry.win.isDestroyed()) continue
      entry.win.hide()
    }
  }

  /** Explicit initiator if alive, else the focused window, else any live window. */
  private _resolveQuitRequester(requestingWindowId?: number): WindowEntry | undefined {
    if (this._windows.size === 0) return undefined
    if (requestingWindowId !== undefined) {
      const requested = this._windows.get(requestingWindowId)
      if (requested && !requested.win.isDestroyed()) return requested
    }
    const focusedId = this.getFocusedWindowId()
    if (focusedId !== null) {
      const focused = this._windows.get(focusedId)
      if (focused && !focused.win.isDestroyed()) return focused
    }
    for (const entry of this._windows.values()) {
      if (!entry.win.isDestroyed()) return entry
    }
    return undefined
  }

  /**
   * The requester disappeared while deciding. With other windows left, cancel
   * so the user can retry; with none left, commit so the app does not linger
   * with no windows.
   */
  private _resolveQuitAfterRequesterGone(): boolean {
    if (this._hasLiveWindows()) return false
    this.markQuitConfirmed()
    return true
  }

  private _hasLiveWindows(): boolean {
    for (const entry of this._windows.values()) {
      if (!entry.win.isDestroyed()) return true
    }
    return false
  }

  isQuitConfirmed(): boolean {
    return this._quitConfirmed
  }

  /** Commit to quitting: skip further before-quit prompts and let every window's
   *  close handler bypass the per-window confirm. */
  markQuitConfirmed(): void {
    this._quitConfirmed = true
    // Quit is final: auxiliary windows cannot be migrated and their veto would
    // otherwise block app shutdown.
    this._auxiliaryWindows.disposeAll('app-quit')
    for (const id of this._windows.keys()) this._allowClose.add(id)
  }

  /** Run the renderer veto round-trip for a single window close, then close. */
  private async _confirmAndClose(entry: WindowEntry): Promise<void> {
    const proceed = await this._canProceed(
      entry.win.id,
      entry.rendererLifecycle,
      ShutdownReason.CloseWindow,
    )
    if (!proceed) return
    this._allowClose.add(entry.win.id)
    if (!entry.win.isDestroyed()) entry.win.close()
  }

  /** Ask the renderer; treat an unreachable renderer / error / timeout as "proceed". */
  private async _canProceed(
    windowId: number,
    rendererLifecycle: IRendererLifecycleService,
    reason: ShutdownReason,
    context?: ShutdownConfirmationContext,
  ): Promise<boolean> {
    // A wedged renderer (e.g. a hung JS main thread) may never answer the veto
    // round-trip. The IPC channel only rejects on window teardown, so without a
    // timeout here the quit/close flow would hang silently forever. Bound the
    // wait and treat a non-answer as "release the veto" — an unresponsive
    // renderer must not be able to block the app from quitting. Once the
    // renderer reports the prompt is on screen, the wait is the user's decision.
    const logger = this._opts.logService.createLogger({ id: 'window', name: 'Window' })
    const promptAckId = ++this._nextPromptAckId
    let firstTimer: ReturnType<typeof setTimeout> | undefined
    let decisionTimer: ReturnType<typeof setTimeout> | undefined
    let resolveDecisionDeadline!: (proceed: boolean) => void
    const firstDeadline = new Promise<boolean>((resolve) => {
      firstTimer = setTimeout(() => {
        logger.warn(
          `confirmShutdown timed out after ${CONFIRM_SHUTDOWN_TIMEOUT_MS}ms id=${windowId} reason=${reason}; proceeding`,
        )
        resolve(true)
      }, CONFIRM_SHUTDOWN_TIMEOUT_MS)
    })
    const decisionDeadline = new Promise<boolean>((resolve) => {
      resolveDecisionDeadline = resolve
    })
    this._promptAckCallbacks.set(promptAckId, {
      windowId,
      onShown: () => {
        clearTimeout(firstTimer)
        decisionTimer = setTimeout(() => {
          logger.warn(
            `shutdown prompt unanswered after ${SHUTDOWN_PROMPT_DECISION_TIMEOUT_MS}ms id=${windowId} reason=${reason}; proceeding`,
          )
          resolveDecisionDeadline(true)
        }, SHUTDOWN_PROMPT_DECISION_TIMEOUT_MS)
      },
    })

    try {
      const confirm = rendererLifecycle.confirmShutdown(reason, { ...context, promptAckId })
      // If a deadline wins the race, a late rejection from the renderer (e.g.
      // the channel disposed during window teardown) would surface as an
      // unhandled rejection — the race no longer observes it.
      void confirm.catch(() => undefined)
      return await Promise.race([confirm, firstDeadline, decisionDeadline])
    } catch {
      return true
    } finally {
      // The renderer answered (or the channel rejected) before the deadline:
      // cancel the timers so they cannot fire later and log a phantom timeout
      // for a round-trip that actually succeeded.
      clearTimeout(firstTimer)
      clearTimeout(decisionTimer)
      this._promptAckCallbacks.delete(promptAckId)
    }
  }

  /**
   * If a window already has the given workspace open, focus it and return true;
   * otherwise return false. Used to avoid opening the same folder in two windows
   * (which would also race on the same workspaces/<id>.json backend).
   */
  private _focusWindowForWorkspace(workspaceId: string): boolean {
    const entry = this._findWindowForWorkspace(workspaceId)
    if (!entry) return false
    if (!entry.win.isDestroyed()) this.focusWindow(entry.win.id)
    return true
  }

  /** Locate the (live) window entry whose workspace matches `workspaceId`, if any. */
  private _findWindowForWorkspace(workspaceId: string): WindowEntry | undefined {
    for (const entry of this._windows.values()) {
      const current = entry.workspace.current
      if (current && workspaceIdFromUri(current.folder.toString()) === workspaceId) {
        return entry
      }
    }
    return undefined
  }

  /**
   * Locate the (live) window entry whose workspace contains `folder` on the same
   * host. Used by `openWindowForFolder` for a brand-new session rooted at a
   * nested folder: that window already owns the surrounding workspace, so the
   * session stays live-resumable there.
   */
  private _findWindowForAncestorWorkspace(folder: URI): WindowEntry | undefined {
    const platform = normalizePlatform(process.platform)
    for (const entry of this._windows.values()) {
      const current = entry.workspace.current
      if (current && isEqualOrParentResource(folder, current.folder, platform)) {
        return entry
      }
    }
    return undefined
  }

  private _scheduleSessionPersist(): void {
    if (this._quitting) return
    this._sessionStore.schedule()
  }

  /**
   * Snapshot source for the session store. Hidden windows are filtered here, not
   * in the store: visible windows always persist, and an all-hidden set keeps
   * only the most recently hidden window so a tray full of closed windows is
   * not restored en masse on the next start.
   */
  private _persistableWindowEntries(): IWindowSnapshotEntry[] {
    const candidates: Array<{
      entry: IWindowSnapshotEntry
      hidden: boolean
      hiddenSeq: number
    }> = []
    for (const [id, entry] of this._windows) {
      if (entry.win.isDestroyed()) continue
      const hiddenSeq = this._hiddenSeq.get(id)
      candidates.push({
        entry: {
          win: entry.win,
          workspace: entry.workspace,
          remoteAuthority: entry.remoteAuthority,
        },
        hidden: hiddenSeq !== undefined,
        hiddenSeq: hiddenSeq ?? 0,
      })
    }
    return planSessionPersist(candidates)
  }

  private _persistSessionNow(): Promise<void> {
    return this._sessionStore.persistNow()
  }

  dispose(): void {
    const logger = this._opts.logService.createLogger({ id: 'window', name: 'Window' })
    logger.info(`dispose windows=${this._windows.size}`)
    this._sessionStore.cancel()
    this._auxiliaryWindows.dispose()
    for (const { disposables } of this._windows.values()) {
      disposables.dispose()
    }
    this._windows.clear()
    this._hiddenSeq.clear()
    this._onDidChangeWindows.dispose()
    this._onDidChangeFocusedWindow.dispose()
  }
}
