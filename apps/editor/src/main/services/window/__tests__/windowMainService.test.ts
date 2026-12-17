/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/main/services/window/windowMainService.ts
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { combinedDisposable, ShutdownReason, URI } from '@universe-editor/platform'
import { getTempRoot } from '@universe-editor/temp-root'
import { windowOwner } from '@universe-editor/node-services'
import { processLifecycle } from '../../process/processLifecycle.js'
import { VimInputMethodSharedState } from '../../vimInputMethod/vimInputMethodMainService.js'
import type { IWorkspaceFolderOpenGuard } from '../../workspace/folderOpenGuard.js'

// --- Mock IPC bootstrap ---
vi.mock('../../../ipc/registerMainServices.js', () => ({
  bootstrapWindowIpc: vi.fn(() => ({
    disposable: combinedDisposable(),
    rendererLifecycle: { confirmShutdown: vi.fn().mockResolvedValue(true) },
  })),
}))

// --- Mock per-window workspace stack (kept lightweight; exercised in their own
//     unit/integration tests). Avoids real fs watchers / storage in this test. ---
vi.mock('../../storage/storageMainService.js', () => ({
  MainStorageService: vi.fn().mockImplementation(() => ({
    flush: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  })),
}))
vi.mock('../../workspace/workspaceMainService.js', () => ({
  WorkspaceMainService: vi.fn().mockImplementation(() => ({
    current: null,
    onDidChangeWorkspace: vi.fn(() => ({ dispose: vi.fn() })),
    restoreCurrent: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  })),
}))
vi.mock('../../userData/userDataMainService.js', () => ({
  UserDataMainService: vi.fn().mockImplementation(() => ({ dispose: vi.fn() })),
}))
vi.mock('../../workspace/electronFolderDialog.js', () => ({
  ElectronFolderDialog: vi.fn().mockImplementation(() => ({})),
}))

// --- Electron mock ---
const windowIdCounter = { value: 1 }

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((_name: string) => join(getTempRoot(), 'ue-wintest')),
  },
  BrowserWindow: Object.assign(
    vi.fn().mockImplementation(() => ({
      id: windowIdCounter.value++,
      on: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
      show: vi.fn(),
      showInactive: vi.fn(),
      hide: vi.fn(),
      focus: vi.fn(),
      restore: vi.fn(),
      reload: vi.fn(),
      close: vi.fn(),
      maximize: vi.fn(),
      setFullScreen: vi.fn(),
      setPosition: vi.fn(),
      loadURL: vi.fn().mockResolvedValue(undefined),
      loadFile: vi.fn().mockResolvedValue(undefined),
      isDestroyed: vi.fn().mockReturnValue(false),
      isMinimized: vi.fn().mockReturnValue(false),
      isMaximized: vi.fn().mockReturnValue(false),
      isFocused: vi.fn().mockReturnValue(false),
      isFullScreen: vi.fn().mockReturnValue(false),
      getNormalBounds: vi.fn().mockReturnValue({ x: 0, y: 0, width: 1280, height: 800 }),
      getBounds: vi.fn().mockReturnValue({ x: 0, y: 0, width: 1280, height: 800 }),
      webContents: {
        toggleDevTools: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        openDevTools: vi.fn(),
        isDevToolsOpened: vi.fn().mockReturnValue(false),
        setWindowOpenHandler: vi.fn(),
        send: vi.fn(),
        getOSProcessId: vi.fn().mockReturnValue(1000),
      },
    })),
    {
      getFocusedWindow: vi.fn(() => null),
      getAllWindows: vi.fn(() => []),
    },
  ),
  dialog: {
    showMessageBox: vi.fn().mockResolvedValue({ response: 1, checkboxChecked: false }),
  },
  screen: {
    getAllDisplays: vi.fn().mockReturnValue([]),
    getDisplayNearestPoint: vi.fn().mockReturnValue({ id: 1 }),
  },
  nativeTheme: { shouldUseDarkColors: true, on: () => {}, removeListener: () => {} },
}))

// Import after mocks
const {
  WindowMainService,
  READY_TO_SHOW_TIMEOUT_MS,
  CRASH_RELOAD_TIMEOUT_MS,
  CRASH_STORM_WINDOW_MS,
} = await import('../windowMainService.js')
const { bootstrapWindowIpc } = await import('../../../ipc/registerMainServices.js')
const { LogMainService } = await import('../../log/logMainService.js')
const { WorkspaceMainService } = await import('../../workspace/workspaceMainService.js')
const { UserDataMainService } = await import('../../userData/userDataMainService.js')
const { createStubWatcherProcessClient } = await import('@universe-editor/node-services')
const { BrowserWindow, dialog } = await import('electron')

function grabLastWindowCloseHandler(): (e: { preventDefault: () => void }) => void {
  const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
    on: { mock: { calls: Array<[string, (...args: never[]) => void]> } }
  }
  // The window registers more than one `close` listener (geometry tracking plus
  // the teardown handler). The disposal handler is registered last, so take the
  // final `close` call — not the first.
  const call = win.on.mock.calls.filter(([event]) => event === 'close').at(-1)
  if (!call) throw new Error('no close handler registered')
  return call[1] as (e: { preventDefault: () => void }) => void
}

interface CrashDetails {
  reason: string
  exitCode?: number
}

function grabRenderProcessGoneHandler(): (e: unknown, details: CrashDetails) => void {
  const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
    webContents: { on: { mock: { calls: Array<[string, (...args: never[]) => void]> } } }
  }
  const call = win.webContents.on.mock.calls.find(([event]) => event === 'render-process-gone')
  if (!call) throw new Error('no render-process-gone handler registered')
  return call[1] as (e: unknown, details: CrashDetails) => void
}

function grabReadyToShowHandler(): () => void {
  const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
    once: { mock: { calls: Array<[string, (...args: never[]) => void]> } }
  }
  const call = win.once.mock.calls.find(([event]) => event === 'ready-to-show')
  if (!call) throw new Error('no ready-to-show handler registered')
  return call[1] as () => void
}

interface NavigationDetails {
  isMainFrame: boolean
  isSameDocument: boolean
}

function grabMainFrameNavigationHandler(): (details: NavigationDetails) => void {
  const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
    webContents: { on: { mock: { calls: Array<[string, (...args: never[]) => void]> } } }
  }
  const call = win.webContents.on.mock.calls.find(([event]) => event === 'did-start-navigation')
  if (!call) throw new Error('no did-start-navigation handler registered')
  return call[1] as (details: NavigationDetails) => void
}

function simulateInitialLoad(): void {
  const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
    webContents: { on: { mock: { calls: Array<[string, (...args: never[]) => void]> } } }
  }
  const calls = win.webContents.on.mock.calls.filter(([event]) => event === 'did-finish-load')
  if (calls.length === 0) throw new Error('no did-finish-load handler registered')
  for (const [, handler] of calls) handler()
}

function grabWindowClosedHandler(): () => void {
  const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
    on: { mock: { calls: Array<[string, (...args: never[]) => void]> } }
  }
  const call = win.on.mock.calls.find(([event]) => event === 'closed')
  if (!call) throw new Error('no closed handler registered')
  return call[1] as () => void
}

function grabDidFinishLoadHandler(): () => void {
  const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
    webContents: { once: { mock: { calls: Array<[string, (...args: never[]) => void]> } } }
  }
  const call = win.webContents.once.mock.calls.find(([event]) => event === 'did-finish-load')
  if (!call) throw new Error('no did-finish-load handler registered')
  return call[1] as () => void
}

function lastWindow(): {
  show: ReturnType<typeof vi.fn>
  showInactive: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
  restore: ReturnType<typeof vi.fn>
  isMinimized: ReturnType<typeof vi.fn>
  isFocused: ReturnType<typeof vi.fn>
} {
  return vi.mocked(BrowserWindow).mock.results.at(-1)?.value as never
}

function makeOpts() {
  const logService = new LogMainService()
  return {
    appServices: {
      ping: {} as never,
      fileSystem: {} as never,
      fileClipboard: {} as never,
      fileSearch: {} as never,
      textSearch: {} as never,
      fileWatcher: {} as never,
      recentWorkspaces: {} as never,
      acpHost: {} as never,
      mcpClient: { stopAllForWindow: () => Promise.resolve() } as never,
      acpTerminal: {} as never,
      extensionHost: {} as never,
      extensionManagement: {} as never,
      extensionGallery: {} as never,
      typescriptLanguage: {} as never,
      claudeBinary: {} as never,
      claudeConfig: {} as never,
      codexBinary: {} as never,
      codexConfig: {} as never,
      disposableLeak: {} as never,
      update: {} as never,
      releaseNotes: {} as never,
      docs: {} as never,
      performance: {} as never,
      usage: {} as never,
      sessionSwitcher: {
        registerWindow: () => {},
        unregisterWindow: () => {},
        getAllSessions: vi.fn().mockResolvedValue([]),
      } as never,
      configLocation: {
        onDidChangeConfigDir: () => ({ dispose: () => {} }),
        currentDir: '',
      } as never,
      aiModel: {} as never,
      aiDebug: {} as never,
      remoteSchema: {} as never,
      exchangeRate: {} as never,
      resourceAccess: {} as never,
      environmentSnapshot: {} as never,
      vimInputMethodState: new VimInputMethodSharedState(),
      errorSink: { recordLocal: vi.fn() } as never,
      diagnostics: { invalidateWindowRenderer: () => {} } as never,
      issueReporter: {} as never,
      processMonitor: {} as never,
      bugRecorder: {} as never,
      watcherProcess: createStubWatcherProcessClient(),
      remoteConnection: {} as never,
      remoteStatus: {} as never,
      mobileGateway: {
        registerWindowBridge: () => {},
        unregisterWindowBridge: () => {},
      } as never,
      triggers: {
        registerWindowHost: () => {},
        unregisterWindowHost: () => {},
        setWindowProvider: () => {},
        failActiveRunsForWindow: vi.fn(),
      } as never,
    },
    logService,
    e2eEnabled: false,
    silentE2E: false,
    extensionDevelopment: false,
    rendererDebug: false,
    preloadPath: '/preload/index.cjs',
    auxiliaryPreloadPath: '/preload/auxiliary.cjs',
    rendererUrl: 'http://localhost:5173',
    getConfigDir: () => join(getTempRoot(), 'ue-wintest'),
    getConfigurationDefaults: () => ({}),
    folderOpenGuard: {
      async probe() {
        return null
      },
      async report() {},
    } as IWorkspaceFolderOpenGuard,
  }
}

// Every service created through this helper is disposed after the test so the
// session-store debounce timer never outlives it.
type WindowMainServiceInstance = InstanceType<typeof WindowMainService>
const openServices: WindowMainServiceInstance[] = []
function makeService(opts = makeOpts()): WindowMainServiceInstance {
  const svc = new WindowMainService(opts)
  openServices.push(svc)
  return svc
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

describe('WindowMainService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    windowIdCounter.value = 1
  })

  afterEach(() => {
    for (const svc of openServices.splice(0)) svc.dispose()
  })

  describe('render-process-gone crash recovery', () => {
    it('records the crash in the error sink and skips the native modal in E2E', async () => {
      const opts = makeOpts()
      opts.e2eEnabled = true
      const svc = makeService(opts)
      await svc.createWindow()
      const errorSink = opts.appServices.errorSink as { recordLocal: ReturnType<typeof vi.fn> }
      grabRenderProcessGoneHandler()(undefined, { reason: 'crashed', exitCode: 1 })
      expect(errorSink.recordLocal).toHaveBeenCalledWith(
        'renderProcessGone',
        expect.stringContaining('crashed'),
        expect.stringMatching(/^renderer:\d+$/),
      )
      expect(vi.mocked(dialog.showMessageBox)).not.toHaveBeenCalled()
    })

    it('ignores clean-exit entirely', async () => {
      const opts = makeOpts()
      const svc = makeService(opts)
      await svc.createWindow()
      const errorSink = opts.appServices.errorSink as { recordLocal: ReturnType<typeof vi.fn> }
      grabRenderProcessGoneHandler()(undefined, { reason: 'clean-exit' })
      expect(errorSink.recordLocal).not.toHaveBeenCalled()
      expect(vi.mocked(dialog.showMessageBox)).not.toHaveBeenCalled()
      expect(
        (
          opts.appServices.triggers as unknown as {
            failActiveRunsForWindow: ReturnType<typeof vi.fn>
          }
        ).failActiveRunsForWindow,
      ).not.toHaveBeenCalled()
    })

    it('releases the crashed renderer’s trigger runs', async () => {
      const opts = makeOpts()
      opts.e2eEnabled = true
      const svc = makeService(opts)
      const id = await svc.createWindow()
      grabRenderProcessGoneHandler()(undefined, { reason: 'crashed' })
      expect(
        (
          opts.appServices.triggers as unknown as {
            failActiveRunsForWindow: ReturnType<typeof vi.fn>
          }
        ).failActiveRunsForWindow,
      ).toHaveBeenCalledWith(id, 'crashed')
    })

    it('offers a reload dialog outside E2E and reloads on confirm', async () => {
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false })
      const svc = makeService()
      await svc.createWindow()
      grabRenderProcessGoneHandler()(undefined, { reason: 'oom' })
      await vi.waitFor(() => {
        expect(vi.mocked(dialog.showMessageBox)).toHaveBeenCalledTimes(1)
      })
      const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as { reload: unknown }
      await vi.waitFor(() => {
        expect(win.reload).toHaveBeenCalledTimes(1)
      })
    })

    it('de-bounces a crash storm into a single dialog', async () => {
      const svc = makeService()
      await svc.createWindow()
      const handler = grabRenderProcessGoneHandler()
      handler(undefined, { reason: 'crashed' })
      handler(undefined, { reason: 'crashed' })
      handler(undefined, { reason: 'crashed' })
      await vi.waitFor(() => {
        expect(vi.mocked(dialog.showMessageBox)).toHaveBeenCalledTimes(1)
      })
    })

    it("reclaims the crashed window's MCP servers and process tree through the lifecycle registry", async () => {
      const opts = makeOpts()
      const mcpStopAll = vi.fn(() => Promise.resolve())
      opts.appServices.mcpClient = { stopAllForWindow: mcpStopAll } as never
      const reclaim = vi.spyOn(processLifecycle, 'reclaimOwner')
      const svc = makeService(opts)
      const id = await svc.createWindow()
      grabRenderProcessGoneHandler()(undefined, { reason: 'oom' })
      expect(mcpStopAll).toHaveBeenCalledWith(id)
      // A crashed window may be reloaded under the same id, so it must not be retired.
      expect(reclaim).toHaveBeenCalledWith(windowOwner(id), {
        reason: 'renderer-gone',
        retire: false,
      })
    })

    describe('renderer generation', () => {
      const makeDiagnosticsOpts = () => {
        const opts = makeOpts()
        const invalidateWindowRenderer = vi.fn()
        opts.appServices.diagnostics = { invalidateWindowRenderer } as never
        return { opts, invalidateWindowRenderer }
      }

      it('bumps the epoch and ends the round on a main-frame navigation', async () => {
        const { opts, invalidateWindowRenderer } = makeDiagnosticsOpts()
        const svc = makeService(opts)
        const id = await svc.createWindow()
        expect(svc.getRendererEpoch(id)).toBe(0)
        simulateInitialLoad()

        grabMainFrameNavigationHandler()({ isMainFrame: true, isSameDocument: false })

        // The heap snapshot round measured the renderer that just went away; it has to
        // end now, not at the next sample, which may never come.
        expect(svc.getRendererEpoch(id)).toBe(1)
        expect(invalidateWindowRenderer).toHaveBeenCalledWith(id, 'window-reloaded')
        // Runs started by the replaced renderer can never report their end.
        expect(
          (
            opts.appServices.triggers as unknown as {
              failActiveRunsForWindow: ReturnType<typeof vi.fn>
            }
          ).failActiveRunsForWindow,
        ).toHaveBeenCalledWith(id, 'reloaded')
      })

      it('leaves subframe and same-document navigations alone', async () => {
        const { opts, invalidateWindowRenderer } = makeDiagnosticsOpts()
        const svc = makeService(opts)
        const id = await svc.createWindow()
        simulateInitialLoad()
        const navigate = grabMainFrameNavigationHandler()

        navigate({ isMainFrame: false, isSameDocument: false })
        navigate({ isMainFrame: true, isSameDocument: true })

        // An iframe load or a hash change is not a new renderer: the heap is the same one.
        expect(svc.getRendererEpoch(id)).toBe(0)
        expect(invalidateWindowRenderer).not.toHaveBeenCalled()
      })

      it('gives every navigation a new epoch, so a stale one can never match again', async () => {
        const { opts } = makeDiagnosticsOpts()
        const svc = makeService(opts)
        const id = await svc.createWindow()
        simulateInitialLoad()
        const navigate = grabMainFrameNavigationHandler()
        navigate({ isMainFrame: true, isSameDocument: false })
        const first = svc.getRendererEpoch(id)
        navigate({ isMainFrame: true, isSameDocument: false })
        expect(svc.getRendererEpoch(id)).toBeGreaterThan(first)
      })

      it('drops the epoch and invalidates the window when it closes', async () => {
        const { opts, invalidateWindowRenderer } = makeDiagnosticsOpts()
        const svc = makeService(opts)
        const id = await svc.createWindow()
        simulateInitialLoad()
        grabMainFrameNavigationHandler()({ isMainFrame: true, isSameDocument: false })

        grabWindowClosedHandler()()

        // 0 is "never seen"; a reused window id must not inherit the old generation.
        expect(svc.getRendererEpoch(id)).toBe(0)
        expect(invalidateWindowRenderer).toHaveBeenLastCalledWith(id, 'window-closed')
      })
    })

    describe('unanswered-dialog recovery', () => {
      /** The dialog is window-modal, so an answer that never comes is a black window. */
      const neverAnswered = (): void => {
        vi.mocked(dialog.showMessageBox).mockImplementation(
          () => new Promise<never>(() => undefined),
        )
      }
      const lastWindowMock = (): { reload: ReturnType<typeof vi.fn> } =>
        vi.mocked(BrowserWindow).mock.results.at(-1)?.value as never

      it('reloads on its own once the deadline passes', async () => {
        const svc = makeService()
        await svc.createWindow()
        const win = lastWindowMock()
        vi.useFakeTimers()
        try {
          neverAnswered()
          grabRenderProcessGoneHandler()(undefined, { reason: 'oom' })

          expect(win.reload).not.toHaveBeenCalled()
          vi.advanceTimersByTime(CRASH_RELOAD_TIMEOUT_MS)
          expect(win.reload).toHaveBeenCalledTimes(1)
        } finally {
          vi.useRealTimers()
        }
      })

      it('a click before the deadline wins — the deadline does not fire again', async () => {
        vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false })
        const svc = makeService()
        await svc.createWindow()
        const win = lastWindowMock()
        vi.useFakeTimers()
        try {
          grabRenderProcessGoneHandler()(undefined, { reason: 'crashed' })
          for (let i = 0; i < 5; i++) await Promise.resolve()
          expect(win.reload).toHaveBeenCalledTimes(1)

          vi.advanceTimersByTime(CRASH_RELOAD_TIMEOUT_MS * 2)
          // A second reload here would mean the user's answer raced the timer.
          expect(win.reload).toHaveBeenCalledTimes(1)
        } finally {
          vi.useRealTimers()
        }
      })

      it('stops auto-reloading a window that keeps crashing', async () => {
        const svc = makeService()
        await svc.createWindow()
        const win = lastWindowMock()
        vi.useFakeTimers()
        try {
          neverAnswered()
          const handler = grabRenderProcessGoneHandler()
          // Each reload re-runs the restore work that killed the renderer, so a
          // window that keeps dying gets a couple of automatic attempts and then
          // waits for a person — a reload loop is harder to escape than a black window.
          for (let i = 0; i < 3; i++) {
            handler(undefined, { reason: 'oom' })
            vi.advanceTimersByTime(CRASH_RELOAD_TIMEOUT_MS)
          }
          expect(win.reload).toHaveBeenCalledTimes(2)
        } finally {
          vi.useRealTimers()
        }
      })

      it('does not count crashes older than the storm window', async () => {
        const svc = makeService()
        await svc.createWindow()
        const win = lastWindowMock()
        vi.useFakeTimers()
        try {
          neverAnswered()
          const handler = grabRenderProcessGoneHandler()
          // Three lone crashes spread over a quarter of an hour is an app left
          // running for days, not a storm — it must keep recovering by itself.
          for (let i = 0; i < 3; i++) {
            handler(undefined, { reason: 'oom' })
            vi.advanceTimersByTime(CRASH_STORM_WINDOW_MS)
          }
          expect(win.reload).toHaveBeenCalledTimes(3)

          handler(undefined, { reason: 'oom' })
          vi.advanceTimersByTime(CRASH_RELOAD_TIMEOUT_MS)
          expect(win.reload).toHaveBeenCalledTimes(4)
        } finally {
          vi.useRealTimers()
        }
      })

      it('a failing dialog during a storm must not become a back door into the loop', async () => {
        vi.mocked(dialog.showMessageBox).mockRejectedValue(new Error('window is gone'))
        const svc = makeService()
        await svc.createWindow()
        const win = lastWindowMock()
        const handler = grabRenderProcessGoneHandler()
        for (let i = 0; i < 3; i++) {
          handler(undefined, { reason: 'oom' })
          for (let tick = 0; tick < 5; tick++) await Promise.resolve()
        }
        // Two automatic attempts land before the threshold; the third crash is a storm,
        // where reloading is what keeps the loop going — a rejected dialog must not
        // reload past the backoff.
        expect(win.reload).toHaveBeenCalledTimes(2)
      })
    })
  })

  describe('window-close reclaim', () => {
    it("reclaims the closed window's MCP servers and process tree, retiring the window id", async () => {
      // A normal close is the common case: the renderer's beforeunload stop is
      // best-effort and leaks the host when the frame goes away first.
      const opts = makeOpts()
      const mcpStopAll = vi.fn(() => Promise.resolve())
      opts.appServices.mcpClient = { stopAllForWindow: mcpStopAll } as never
      const reclaim = vi.spyOn(processLifecycle, 'reclaimOwner')
      const svc = makeService(opts)
      const id = await svc.createWindow()
      grabWindowClosedHandler()()
      expect(mcpStopAll).toHaveBeenCalledWith(id)
      // Retired: a spawn still in flight for this window is rejected and stops itself.
      expect(reclaim).toHaveBeenCalledWith(windowOwner(id), {
        reason: 'window-closed',
        retire: true,
      })
    })
  })

  describe('getLastRenderCrash', () => {
    function grabClosedHandler(): () => void {
      const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
        on: { mock: { calls: Array<[string, (...args: never[]) => void]> } }
      }
      const call = win.on.mock.calls.find(([event]) => event === 'closed')
      if (!call) throw new Error('no closed handler registered')
      return call[1] as () => void
    }

    it('returns null for a window that never crashed', async () => {
      const svc = makeService()
      const id = await svc.createWindow()
      expect(svc.getLastRenderCrash(id)).toBeNull()
    })

    it('records reason and timestamp for an oom crash', async () => {
      const svc = makeService()
      const id = await svc.createWindow()
      const before = Date.now()
      grabRenderProcessGoneHandler()(undefined, { reason: 'oom' })
      const info = svc.getLastRenderCrash(id)
      expect(info?.reason).toBe('oom')
      expect(info?.at).toBeGreaterThanOrEqual(before)
      expect(info?.at).toBeLessThanOrEqual(Date.now())
    })

    it('does not record a clean-exit', async () => {
      const svc = makeService()
      const id = await svc.createWindow()
      grabRenderProcessGoneHandler()(undefined, { reason: 'clean-exit' })
      expect(svc.getLastRenderCrash(id)).toBeNull()
    })

    it('a later crash overwrites the earlier record', async () => {
      const svc = makeService()
      const id = await svc.createWindow()
      const handler = grabRenderProcessGoneHandler()
      handler(undefined, { reason: 'crashed' })
      handler(undefined, { reason: 'oom' })
      expect(svc.getLastRenderCrash(id)?.reason).toBe('oom')
    })

    it('drops the record when the window closes', async () => {
      const svc = makeService()
      const id = await svc.createWindow()
      grabRenderProcessGoneHandler()(undefined, { reason: 'oom' })
      expect(svc.getLastRenderCrash(id)).not.toBeNull()
      grabClosedHandler()()
      expect(svc.getLastRenderCrash(id)).toBeNull()
    })
  })

  it('createWindow returns a numeric window id', async () => {
    const svc = makeService()
    const id = await svc.createWindow()
    expect(typeof id).toBe('number')
  })

  it('getWindows returns the created window', async () => {
    const svc = makeService()
    await svc.createWindow()
    expect(svc.getWindows()).toHaveLength(1)
  })

  it('createWindow twice registers two distinct windows', async () => {
    const svc = makeService()
    const id1 = await svc.createWindow()
    const id2 = await svc.createWindow()
    expect(id1).not.toBe(id2)
    expect(svc.getWindows()).toHaveLength(2)
  })

  it('routes an update quit confirmation to the requesting window', async () => {
    const backgroundLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn().mockResolvedValue(true),
    }
    const requestingLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn().mockResolvedValue(true),
    }
    vi.mocked(bootstrapWindowIpc)
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: backgroundLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: requestingLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
    const opts = makeOpts()
    const getAllSessions = vi.fn().mockResolvedValue([
      {
        windowId: 1,
        workspaceName: 'background',
        sessionId: 'running-session',
        title: 'Running',
        status: 'running',
        agentId: 'claude',
      },
    ])
    Object.assign(opts.appServices.sessionSwitcher, { getAllSessions })
    const svc = makeService(opts)
    await svc.createWindow()
    const requestingWindowId = await svc.createWindow()

    const confirmed = await svc.confirmQuit(requestingWindowId)

    expect(confirmed).toBe(true)
    expect(getAllSessions).toHaveBeenCalledTimes(1)
    expect(requestingLifecycle.confirmShutdown).toHaveBeenCalledWith(ShutdownReason.Quit, {
      runningSessions: {
        promptWindowCount: 0,
        otherWindows: [{ workspaceName: 'background', count: 1 }],
      },
      promptAckId: expect.any(Number),
    })
    expect(backgroundLifecycle.confirmShutdown).toHaveBeenCalledWith(ShutdownReason.Quit, {
      skipRunningSessionPrompt: true,
      promptAckId: expect.any(Number),
    })
    expect(requestingLifecycle.confirmShutdown.mock.invocationCallOrder[0]).toBeLessThan(
      backgroundLifecycle.confirmShutdown.mock.invocationCallOrder[0]!,
    )
  })

  it('routes a File -> Exit quit to the initiating window', async () => {
    const otherLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn().mockResolvedValue(true),
    }
    const requestingLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn().mockResolvedValue(true),
    }
    vi.mocked(bootstrapWindowIpc)
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: otherLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: requestingLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
    const opts = makeOpts()
    const getAllSessions = vi.fn().mockResolvedValue([
      {
        windowId: 2,
        workspaceName: 'requesting',
        sessionId: 'own-running',
        title: 'Own',
        status: 'running',
        agentId: 'claude',
      },
      {
        windowId: 1,
        workspaceName: 'other',
        sessionId: 'other-background',
        title: 'Other',
        status: 'background',
        agentId: 'claude',
      },
      {
        windowId: 2,
        workspaceName: 'requesting',
        sessionId: 'own-idle',
        title: 'Idle',
        status: 'idle',
        agentId: 'claude',
      },
    ])
    Object.assign(opts.appServices.sessionSwitcher, { getAllSessions })
    const svc = makeService(opts)
    await svc.createWindow()
    const requestingWindowId = await svc.createWindow()

    svc.prepareQuit(requestingWindowId)
    await expect(svc.confirmQuitFromPendingRequest()).resolves.toBe(true)

    expect(requestingLifecycle.confirmShutdown).toHaveBeenCalledWith(ShutdownReason.Quit, {
      runningSessions: {
        promptWindowCount: 1,
        otherWindows: [{ workspaceName: 'other', count: 1 }],
      },
      promptAckId: expect.any(Number),
    })
    expect(otherLifecycle.confirmShutdown).toHaveBeenCalledWith(ShutdownReason.Quit, {
      skipRunningSessionPrompt: true,
      promptAckId: expect.any(Number),
    })
  })

  it('exempts the CLI quit initiator session from the running-session prompt', async () => {
    const otherLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn().mockResolvedValue(true),
    }
    const requestingLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn().mockResolvedValue(true),
    }
    vi.mocked(bootstrapWindowIpc)
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: otherLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: requestingLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
    const opts = makeOpts()
    const getAllSessions = vi.fn().mockResolvedValue([
      {
        windowId: 2,
        workspaceName: 'requesting',
        sessionId: 'local-initiator',
        agentSessionId: 'durable-initiator',
        title: 'Initiator',
        status: 'running',
        agentId: 'claude',
      },
      {
        windowId: 1,
        workspaceName: 'other',
        sessionId: 'other-running',
        title: 'Other',
        status: 'running',
        agentId: 'claude',
      },
    ])
    Object.assign(opts.appServices.sessionSwitcher, { getAllSessions })
    const svc = makeService(opts)
    await svc.createWindow()
    const requestingWindowId = await svc.createWindow()

    svc.prepareQuit(requestingWindowId)
    svc.prepareQuitSkipSessions(['durable-initiator'])
    await expect(svc.confirmQuitFromPendingRequest()).resolves.toBe(true)

    expect(requestingLifecycle.confirmShutdown).toHaveBeenCalledWith(ShutdownReason.Quit, {
      runningSessions: {
        promptWindowCount: 0,
        otherWindows: [{ workspaceName: 'other', count: 1 }],
      },
      skipSessionIds: ['durable-initiator'],
      promptAckId: expect.any(Number),
    })
  })

  it('falls back to the focused window when no quit initiator is recorded', async () => {
    const firstLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn().mockResolvedValue(true),
    }
    const focusedLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn().mockResolvedValue(true),
    }
    vi.mocked(bootstrapWindowIpc)
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: firstLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: focusedLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
    const svc = makeService()
    await svc.createWindow()
    const focusedWindowId = await svc.createWindow()
    svc.focusWindow(focusedWindowId)

    await expect(svc.confirmQuitFromPendingRequest()).resolves.toBe(true)

    expect(focusedLifecycle.confirmShutdown).toHaveBeenCalledWith(ShutdownReason.Quit, {
      runningSessions: { promptWindowCount: 0, otherWindows: [] },
      promptAckId: expect.any(Number),
    })
    expect(firstLifecycle.confirmShutdown).toHaveBeenCalledWith(ShutdownReason.Quit, {
      skipRunningSessionPrompt: true,
      promptAckId: expect.any(Number),
    })
  })

  it('reuses the in-flight confirmation for repeated quit requests', async () => {
    const gate = deferred<boolean>()
    const lifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn(() => gate.promise),
    }
    vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
      disposable: combinedDisposable(),
      rendererLifecycle: lifecycle,
      rendererSessions: {} as never,
      rendererMobileBridge: {} as never,
      rendererTriggerRunHost: {} as never,
    }))
    const opts = makeOpts()
    const getAllSessions = vi.fn().mockResolvedValue([])
    Object.assign(opts.appServices.sessionSwitcher, { getAllSessions })
    const svc = makeService(opts)
    const windowId = await svc.createWindow()

    const first = svc.confirmQuit(windowId)
    const second = svc.confirmQuit(windowId)
    expect(second).toBe(first)
    await vi.waitFor(() => expect(lifecycle.confirmShutdown).toHaveBeenCalledTimes(1))

    gate.resolve(true)
    await expect(first).resolves.toBe(true)
    expect(getAllSessions).toHaveBeenCalledTimes(1)
    expect(lifecycle.confirmShutdown).toHaveBeenCalledTimes(1)
  })

  it('blocks window closes while a quit confirmation is in flight', async () => {
    const gate = deferred<boolean>()
    const lifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn(() => gate.promise),
    }
    vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
      disposable: combinedDisposable(),
      rendererLifecycle: lifecycle,
      rendererSessions: {} as never,
      rendererMobileBridge: {} as never,
      rendererTriggerRunHost: {} as never,
    }))
    const svc = makeService()
    const windowId = await svc.createWindow()

    const pending = svc.confirmQuit(windowId)
    await vi.waitFor(() => expect(lifecycle.confirmShutdown).toHaveBeenCalledTimes(1))

    const preventDefault = vi.fn()
    grabLastWindowCloseHandler()({ preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(lifecycle.confirmShutdown).toHaveBeenCalledTimes(1)

    gate.resolve(true)
    await expect(pending).resolves.toBe(true)
  })

  it('waits for the user decision after the renderer reports the prompt is shown', async () => {
    const gate = deferred<boolean>()
    const lifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn((_reason: ShutdownReason, context?: { promptAckId?: number }) => {
        const windowId = svc.getWindows()[0]!.id
        svc.reportShutdownPromptShown(windowId, context!.promptAckId!)
        return gate.promise
      }),
    }
    vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
      disposable: combinedDisposable(),
      rendererLifecycle: lifecycle,
      rendererSessions: {} as never,
      rendererMobileBridge: {} as never,
      rendererTriggerRunHost: {} as never,
    }))
    const svc = makeService()
    const windowId = await svc.createWindow()

    vi.useFakeTimers()
    try {
      const pending = svc.confirmQuit(windowId)
      await vi.advanceTimersByTimeAsync(0)
      expect(lifecycle.confirmShutdown).toHaveBeenCalledTimes(1)

      let settled = false
      void pending.then(() => (settled = true))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(settled).toBe(false)

      gate.resolve(false)
      await expect(pending).resolves.toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels the quit when the initiating window disappears and another remains', async () => {
    const gate = deferred<boolean>()
    const otherLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn().mockResolvedValue(true),
    }
    const requestingLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn(() => gate.promise),
    }
    vi.mocked(bootstrapWindowIpc)
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: otherLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      .mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: requestingLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
    const svc = makeService()
    await svc.createWindow()
    const requestingWindowId = await svc.createWindow()

    const pending = svc.confirmQuit(requestingWindowId)
    await vi.waitFor(() => expect(requestingLifecycle.confirmShutdown).toHaveBeenCalledTimes(1))

    const requestingWindow = vi.mocked(BrowserWindow).mock.results[1]?.value as {
      isDestroyed: ReturnType<typeof vi.fn>
    }
    requestingWindow.isDestroyed.mockReturnValue(true)
    gate.resolve(true)

    await expect(pending).resolves.toBe(false)
    expect(otherLifecycle.confirmShutdown).not.toHaveBeenCalled()
  })

  it('marks only the first created window as the current session first window', async () => {
    const svc = makeService()
    await svc.createWindow()
    await svc.createWindow()

    const calls = vi.mocked(bootstrapWindowIpc).mock.calls
    const firstWindowsService = calls[0]?.[3]
    const secondWindowsService = calls[1]?.[3]

    await expect(firstWindowsService?.isCurrentWindowFirst()).resolves.toBe(true)
    await expect(secondWindowsService?.isCurrentWindowFirst()).resolves.toBe(false)
  })

  it('dispose clears all windows', async () => {
    const svc = makeService()
    await svc.createWindow()
    svc.dispose()
    expect(svc.getWindows()).toHaveLength(0)
  })

  it('getWindowById returns undefined for unknown id', async () => {
    const svc = makeService()
    expect(svc.getWindowById(99999)).toBeUndefined()
  })

  describe('e2e silent mode', () => {
    it('shows inactive instead of grabbing foreground at ready-to-show', async () => {
      const opts = makeOpts()
      opts.e2eEnabled = true
      opts.silentE2E = true
      const svc = makeService(opts)
      await svc.createWindow()
      grabReadyToShowHandler()()
      expect(lastWindow().showInactive).toHaveBeenCalled()
      expect(lastWindow().show).not.toHaveBeenCalled()
    })

    it('shows (foreground) at ready-to-show when not silent', async () => {
      const opts = makeOpts()
      opts.e2eEnabled = true
      opts.silentE2E = false
      const svc = makeService(opts)
      await svc.createWindow()
      grabReadyToShowHandler()()
      expect(lastWindow().show).toHaveBeenCalled()
      expect(lastWindow().showInactive).not.toHaveBeenCalled()
    })

    it('focusWindow shows inactive instead of focusing when silent', async () => {
      const opts = makeOpts()
      opts.e2eEnabled = true
      opts.silentE2E = true
      const svc = makeService(opts)
      const id = await svc.createWindow()
      svc.focusWindow(id)
      expect(lastWindow().showInactive).toHaveBeenCalled()
      expect(lastWindow().focus).not.toHaveBeenCalled()
    })

    it('focusWindow restores a minimized window before focusing it', async () => {
      const svc = makeService()
      const id = await svc.createWindow()
      const win = lastWindow()
      win.isMinimized.mockReturnValue(true)

      svc.focusWindow(id)

      expect(win.restore).toHaveBeenCalledTimes(1)
      expect(win.restore.mock.invocationCallOrder[0]).toBeLessThan(
        win.focus.mock.invocationCallOrder[0]!,
      )
    })

    it('focusWindow still focuses a minimized window that reports focused', async () => {
      const svc = makeService()
      const id = await svc.createWindow()
      const win = lastWindow()
      win.isMinimized.mockReturnValue(true)
      win.isFocused.mockReturnValue(true)

      svc.focusWindow(id)

      expect(win.restore).toHaveBeenCalledTimes(1)
      expect(win.focus).toHaveBeenCalledTimes(1)
    })

    it('focusWindow skips the native call when the window is already focused', async () => {
      const svc = makeService()
      const id = await svc.createWindow()
      const win = lastWindow()
      win.isFocused.mockReturnValue(true)

      svc.focusWindow(id)

      expect(win.restore).not.toHaveBeenCalled()
      expect(win.focus).not.toHaveBeenCalled()
    })
  })

  it('restoreSession([]) opens a single empty window', async () => {
    const svc = makeService()
    await svc.restoreSession([])
    expect(svc.getWindows()).toHaveLength(1)
  })

  it('restoreSession with two entries opens two windows', async () => {
    const svc = makeService()
    await svc.restoreSession([
      { workspace: { folder: URI.file('/tmp/a'), name: 'a' }, devToolsOpen: false },
      { workspace: { folder: URI.file('/tmp/b'), name: 'b' }, devToolsOpen: false },
    ])
    expect(svc.getWindows()).toHaveLength(2)
  })

  it('restoreSession dedups entries with the same workspace', async () => {
    const svc = makeService()
    await svc.restoreSession([
      { workspace: { folder: URI.file('/tmp/dup'), name: 'dup' }, devToolsOpen: false },
      { workspace: { folder: URI.file('/tmp/dup'), name: 'dup' }, devToolsOpen: false },
    ])
    expect(svc.getWindows()).toHaveLength(1)
  })

  it('openWindowForFolder aborts on a missing local folder and drops the recent entry', async () => {
    const remove = vi.fn().mockResolvedValue(undefined)
    const report = vi.fn().mockResolvedValue(undefined)
    const probe = vi.fn(async () => ({ problem: 'not-found' as const }))
    const opts = makeOpts()
    opts.folderOpenGuard = { probe, report }
    ;(opts.appServices as { recentWorkspaces: unknown }).recentWorkspaces = { remove }
    const svc = makeService(opts)

    await svc.openWindowForFolder(URI.file('/tmp/gone'))

    expect(probe).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledTimes(1)
    expect(String(remove.mock.calls[0]?.[0])).toContain('/tmp/gone')
    expect(report).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ problem: 'not-found' }),
    )
    expect(svc.getWindows()).toHaveLength(0)
  })

  it('openWindowForFolder keeps the recent entry when the folder is unavailable', async () => {
    const remove = vi.fn().mockResolvedValue(undefined)
    const report = vi.fn().mockResolvedValue(undefined)
    const opts = makeOpts()
    opts.folderOpenGuard = {
      async probe() {
        return { problem: 'unavailable', error: new Error('EACCES') }
      },
      report,
    }
    ;(opts.appServices as { recentWorkspaces: unknown }).recentWorkspaces = { remove }
    const svc = makeService(opts)

    await svc.openWindowForFolder(URI.file('/tmp/locked'))

    expect(remove).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledTimes(1)
    expect(svc.getWindows()).toHaveLength(0)
  })

  it('openWindowForFolder skips the guard for remote folders', async () => {
    const probe = vi.fn(async () => ({ problem: 'not-found' as const }))
    const opts = makeOpts()
    opts.folderOpenGuard = { probe, async report() {} }
    const svc = makeService(opts)

    await svc.openWindowForFolder(URI.parse('remote-ssh://e2e-local/home/dev/project'))

    expect(probe).not.toHaveBeenCalled()
    expect(svc.getWindows()).toHaveLength(1)
  })

  it('openWindowForFolder sends a new-agent-session request to the window already on that workspace', async () => {
    const opts = makeOpts()
    const addRecent = vi.fn().mockResolvedValue(undefined)
    ;(opts.appServices as { recentWorkspaces: unknown }).recentWorkspaces = { add: addRecent }
    const svc = makeService(opts)
    const folder = URI.file('/tmp/req')
    await svc.createWindow({ workspace: { folder, name: 'req' } })
    const workspace = vi.mocked(WorkspaceMainService).mock.results.at(-1)?.value as {
      current: unknown
    }
    workspace.current = { folder, name: 'req' }
    const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
      webContents: { send: ReturnType<typeof vi.fn> }
    }
    const payload = { agentId: 'claude-code', cwd: folder.fsPath }

    await svc.openWindowForFolder(folder, undefined, undefined, payload)

    expect(svc.getWindows()).toHaveLength(1)
    expect(win.webContents.send).toHaveBeenCalledWith('ue:new-agent-session', payload)
    expect(addRecent).toHaveBeenCalledTimes(1)
  })

  it('openWindowForFolder routes a nested cwd to the window that already owns its workspace', async () => {
    const opts = makeOpts()
    const addRecent = vi.fn().mockResolvedValue(undefined)
    ;(opts.appServices as { recentWorkspaces: unknown }).recentWorkspaces = { add: addRecent }
    const svc = makeService(opts)
    const workspaceFolder = URI.file('/tmp/ws')
    await svc.createWindow({ workspace: { folder: workspaceFolder, name: 'ws' } })
    const workspace = vi.mocked(WorkspaceMainService).mock.results.at(-1)?.value as {
      current: unknown
    }
    workspace.current = { folder: workspaceFolder, name: 'ws' }
    const win = vi.mocked(BrowserWindow).mock.results.at(-1)?.value as {
      webContents: { send: ReturnType<typeof vi.fn> }
    }
    const nested = URI.file('/tmp/ws/sub')
    const payload = { agentId: 'claude-code', cwd: nested.fsPath }

    await svc.openWindowForFolder(nested, undefined, undefined, payload)

    expect(svc.getWindows()).toHaveLength(1)
    expect(win.webContents.send).toHaveBeenCalledWith('ue:new-agent-session', payload)
  })

  it('openWindowForFolder passes a new-agent-session request to a fresh window via argv', async () => {
    const svc = makeService()
    const payload = {
      agentId: 'claude-code',
      cwd: '/tmp/fresh',
      authority: 'ssh-remote+box',
    }

    await svc.openWindowForFolder(URI.file('/tmp/fresh'), undefined, undefined, payload)

    expect(svc.getWindows()).toHaveLength(1)
    const options = vi.mocked(BrowserWindow).mock.calls.at(-1)?.[0] as {
      webPreferences?: { additionalArguments?: string[] }
    }
    const flag = '--ue-new-agent-session='
    const arg = options.webPreferences?.additionalArguments?.find((a) => a.startsWith(flag))
    expect(arg).toBeDefined()
    expect(JSON.parse(decodeURIComponent(arg!.slice(flag.length)))).toEqual(payload)
  })

  it('createWindow({ workspace }) restores the workspace before load', async () => {
    const svc = makeService()
    await svc.createWindow({ workspace: { folder: URI.file('/tmp/w'), name: 'w' } })
    const instance = vi.mocked(WorkspaceMainService).mock.results.at(-1)?.value as {
      restoreCurrent: ReturnType<typeof vi.fn>
    }
    expect(instance.restoreCurrent).toHaveBeenCalledTimes(1)
  })

  it('disposes per-window resources synchronously on a confirmed-close window', async () => {
    const svc = makeService()
    await svc.createWindow()
    const userData = vi.mocked(UserDataMainService).mock.results.at(-1)?.value as {
      dispose: ReturnType<typeof vi.fn>
    }
    const close = grabLastWindowCloseHandler()

    // Quit path: mark confirmed so `close` takes the _allowClose branch. On quit
    // the `closed` handler removes the entry from the window map, so the only
    // teardown of per-window disposables is inside `close`. It must run
    // synchronously — deferring it behind a promise loses the race with
    // will-quit → process.exit and leaks every per-window Disposable.
    svc.markQuitConfirmed()
    close({ preventDefault: () => {} })

    expect(userData.dispose).toHaveBeenCalled()
  })

  it('does not warn about a timeout when confirmShutdown answers promptly', async () => {
    // Regression: _canProceed raced the renderer round-trip against an untracked
    // setTimeout. A prompt answer won the race, but the timer was never cleared —
    // 10s later it still fired and logged "confirmShutdown timed out … proceeding",
    // a phantom warning for a confirmation that actually succeeded (seen in the
    // wild as a lone warn exactly 10s after a window closed cleanly).
    const opts = makeOpts()
    const warn = vi.fn()
    vi.spyOn(opts.logService, 'createLogger').mockReturnValue({
      level: 0,
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn,
      error: vi.fn(),
      flush: vi.fn(),
      dispose: vi.fn(),
    } as never)
    const svc = makeService(opts)
    await svc.createWindow()

    vi.useFakeTimers()
    try {
      // The default bootstrapWindowIpc mock answers confirmShutdown immediately.
      await expect(svc.confirmQuit()).resolves.toBe(true)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('proceeds with quit when a wedged renderer never answers confirmShutdown', async () => {
    // A renderer whose main thread is stuck never resolves the veto round-trip.
    // Without the timeout in _canProceed this would hang confirmQuit forever;
    // instead it must release the veto (return true) after CONFIRM_SHUTDOWN_TIMEOUT_MS.
    const wedgedLifecycle = {
      _serviceBrand: undefined,
      confirmShutdown: vi.fn(() => new Promise<boolean>(() => {})), // never settles
    }
    vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
      disposable: combinedDisposable(),
      rendererLifecycle: wedgedLifecycle,
      rendererSessions: {} as never,
      rendererMobileBridge: {} as never,
      rendererTriggerRunHost: {} as never,
    }))
    const svc = makeService()
    await svc.createWindow()

    vi.useFakeTimers()
    try {
      const pending = svc.confirmQuit()
      await vi.advanceTimersByTimeAsync(10_000)
      await expect(pending).resolves.toBe(true)
      expect(wedgedLifecycle.confirmShutdown).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('ready-to-show timeout fallback', () => {
    // The timer is registered inside createWindow, so fake timers must be armed
    // BEFORE `await svc.createWindow()` — unlike the confirmShutdown tests above
    // which arm after. All awaits inside createWindow resolve on microtasks from
    // the mocks, so fake timers never block them.
    function makeWarnLogger(opts: ReturnType<typeof makeOpts>): ReturnType<typeof vi.fn> {
      const warn = vi.fn()
      vi.spyOn(opts.logService, 'createLogger').mockReturnValue({
        level: 0,
        trace: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        warn,
        error: vi.fn(),
        flush: vi.fn(),
        dispose: vi.fn(),
      } as never)
      return warn
    }

    it('shows on did-finish-load (the WSLg-reliable signal) without waiting for ready-to-show', async () => {
      // Under WSLg the renderer finishes in ~1s but the compositor never commits a
      // first frame, so ready-to-show is lost; did-finish-load must show the window.
      vi.useFakeTimers()
      try {
        const opts = makeOpts()
        const info = vi.fn()
        vi.spyOn(opts.logService, 'createLogger').mockReturnValue({
          level: 0,
          trace: vi.fn(),
          debug: vi.fn(),
          info,
          warn: vi.fn(),
          error: vi.fn(),
          flush: vi.fn(),
          dispose: vi.fn(),
        } as never)
        const svc = makeService(opts)
        await svc.createWindow()

        grabDidFinishLoadHandler()()
        expect(lastWindow().show).toHaveBeenCalledTimes(1)
        expect(info).toHaveBeenCalledWith(expect.stringContaining('reason=load'))

        // A late ready-to-show and the now-cleared timeout must not double-show.
        grabReadyToShowHandler()()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(lastWindow().show).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('force-shows with a warning when neither ready-to-show nor did-finish-load fires', async () => {
      vi.useFakeTimers()
      try {
        const opts = makeOpts()
        const warn = makeWarnLogger(opts)
        const svc = makeService(opts)
        await svc.createWindow()

        await vi.advanceTimersByTimeAsync(READY_TO_SHOW_TIMEOUT_MS)

        expect(lastWindow().show).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('timeout'))
      } finally {
        vi.useRealTimers()
      }
    })

    it('shows once on the normal ready-to-show path with no warning', async () => {
      vi.useFakeTimers()
      try {
        const opts = makeOpts()
        const warn = makeWarnLogger(opts)
        const svc = makeService(opts)
        await svc.createWindow()

        grabReadyToShowHandler()()
        expect(lastWindow().show).toHaveBeenCalledTimes(1)
        expect(warn).not.toHaveBeenCalled()

        // Timer must have been cleared — advancing far past the budget must not
        // produce a second show nor a phantom timeout warning.
        await vi.advanceTimersByTimeAsync(60_000)
        expect(lastWindow().show).toHaveBeenCalledTimes(1)
        expect(warn).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not double-show when ready-to-show arrives after the timeout fired', async () => {
      vi.useFakeTimers()
      try {
        const svc = makeService()
        await svc.createWindow()
        await vi.advanceTimersByTimeAsync(READY_TO_SHOW_TIMEOUT_MS)
        expect(lastWindow().show).toHaveBeenCalledTimes(1)

        grabReadyToShowHandler()()
        expect(lastWindow().show).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('never force-shows a window that was closed before the timeout', async () => {
      vi.useFakeTimers()
      try {
        const opts = makeOpts()
        const warn = makeWarnLogger(opts)
        const svc = makeService(opts)
        await svc.createWindow()

        svc.markQuitConfirmed()
        grabLastWindowCloseHandler()({ preventDefault: () => {} })

        await vi.advanceTimersByTimeAsync(READY_TO_SHOW_TIMEOUT_MS + 1000)
        expect(lastWindow().show).not.toHaveBeenCalled()
        expect(warn).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('uses showInactive on the timeout path under silentE2E', async () => {
      vi.useFakeTimers()
      try {
        const opts = { ...makeOpts(), silentE2E: true }
        const svc = makeService(opts)
        await svc.createWindow()

        await vi.advanceTimersByTimeAsync(READY_TO_SHOW_TIMEOUT_MS)

        expect(lastWindow().showInactive).toHaveBeenCalledTimes(1)
        expect(lastWindow().show).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('closeWindowsForRemoteAuthority', () => {
    const REMOTE = 'remote-ssh'

    function windowAt(index: number): {
      close: ReturnType<typeof vi.fn>
      isDestroyed: ReturnType<typeof vi.fn>
    } {
      return vi.mocked(BrowserWindow).mock.results[index]?.value as never
    }

    it('closes only the windows scoped to the authority, sparing local ones', async () => {
      const svc = makeService()
      await svc.createWindow({
        workspace: {
          folder: URI.from({ scheme: REMOTE, authority: 'wsl+ubuntu', path: '/home/u/proj' }),
          name: 'proj',
        },
      })
      await svc.createWindow({ workspace: { folder: URI.file('/tmp/local'), name: 'local' } })

      await expect(svc.closeWindowsForRemoteAuthority('wsl+ubuntu')).resolves.toBe(true)

      expect(windowAt(0).close).toHaveBeenCalledTimes(1)
      expect(windowAt(1).close).not.toHaveBeenCalled()
      // Not the last window — no replacement empty window is opened.
      expect(vi.mocked(BrowserWindow)).toHaveBeenCalledTimes(2)
    })

    it('matches an empty remote-scoped window and normalizes WSL authority case', async () => {
      const svc = makeService()
      await svc.createWindow({ remoteAuthority: 'wsl+Ubuntu' })
      await svc.createWindow({ workspace: { folder: URI.file('/tmp/local'), name: 'local' } })

      await expect(svc.closeWindowsForRemoteAuthority('wsl+UBUNTU')).resolves.toBe(true)

      expect(windowAt(0).close).toHaveBeenCalledTimes(1)
      expect(windowAt(1).close).not.toHaveBeenCalled()
    })

    it('runs the CloseWindow shutdown veto and aborts the whole batch on a veto', async () => {
      const vetoingLifecycle = {
        _serviceBrand: undefined,
        confirmShutdown: vi.fn().mockResolvedValue(false),
      }
      vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: vetoingLifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      const svc = makeService()
      await svc.createWindow({ remoteAuthority: 'myhost' })
      await svc.createWindow({ remoteAuthority: 'myhost' })

      await expect(svc.closeWindowsForRemoteAuthority('myhost')).resolves.toBe(false)

      expect(vetoingLifecycle.confirmShutdown).toHaveBeenCalledWith(ShutdownReason.CloseWindow, {
        promptAckId: expect.any(Number),
      })
      expect(windowAt(0).close).not.toHaveBeenCalled()
      expect(windowAt(1).close).not.toHaveBeenCalled()
    })

    it('opens an empty local window before closing when none would remain', async () => {
      const svc = makeService()
      await svc.createWindow({ remoteAuthority: 'myhost' })

      await expect(svc.closeWindowsForRemoteAuthority('myhost')).resolves.toBe(true)

      expect(vi.mocked(BrowserWindow)).toHaveBeenCalledTimes(2)
      const replacementCreatedAt = vi.mocked(BrowserWindow).mock.invocationCallOrder[1]!
      const remoteClosedAt = windowAt(0).close.mock.invocationCallOrder[0]!
      expect(replacementCreatedAt).toBeLessThan(remoteClosedAt)
    })

    it('is a no-op returning true when no window uses the authority', async () => {
      const svc = makeService()
      await svc.createWindow({ workspace: { folder: URI.file('/tmp/local'), name: 'local' } })

      await expect(svc.closeWindowsForRemoteAuthority('myhost')).resolves.toBe(true)

      expect(windowAt(0).close).not.toHaveBeenCalled()
      expect(vi.mocked(BrowserWindow)).toHaveBeenCalledTimes(1)
    })

    it('getOpenWindowInfos reports the window-scoped remote authority', async () => {
      const svc = makeService()
      await svc.createWindow({ remoteAuthority: 'wsl+Ubuntu' })
      await svc.createWindow({ workspace: { folder: URI.file('/tmp/local'), name: 'local' } })

      const infos = svc.getOpenWindowInfos()
      expect(infos[0]?.remoteAuthority).toBe('wsl+ubuntu')
      expect(infos[1]?.remoteAuthority).toBeUndefined()
    })
  })

  describe('focused-window tracking', () => {
    function grabHandlerAt(windowIndex: number, event: string): () => void {
      const win = vi.mocked(BrowserWindow).mock.results.at(windowIndex)?.value as {
        on: { mock: { calls: Array<[string, (...args: never[]) => void]> } }
      }
      const call = win.on.mock.calls.find(([name]) => name === event)
      if (!call) throw new Error(`no ${event} handler registered`)
      return call[1] as () => void
    }

    function grabWindowFocusHandler(windowIndex = -1): () => void {
      return grabHandlerAt(windowIndex, 'focus')
    }

    function grabWindowClosedHandler(windowIndex = -1): () => void {
      return grabHandlerAt(windowIndex, 'closed')
    }

    it('tracks the last focused window and fires the change event once per id', async () => {
      const svc = makeService()
      const id = await svc.createWindow()
      const listener = vi.fn()
      svc.onDidChangeFocusedWindow(listener)

      grabWindowFocusHandler()()
      grabWindowFocusHandler()() // same id → deduped

      expect(svc.getFocusedWindowId()).toBe(id)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledWith(id)
    })

    it('prefers the OS-focused window over the last focused one', async () => {
      const svc = makeService()
      await svc.createWindow()
      const id2 = await svc.createWindow()

      grabWindowFocusHandler(0)() // lastFocused = first window
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValueOnce({
        id: id2,
        isDestroyed: () => false,
      } as never)

      expect(svc.getFocusedWindowId()).toBe(id2)
    })

    it('falls back to the last focused window when nothing has OS focus', async () => {
      const svc = makeService()
      const id1 = await svc.createWindow()
      const id2 = await svc.createWindow()

      grabWindowFocusHandler(1)() // lastFocused = id2

      expect(svc.getFocusedWindowId()).toBe(id2)
      expect(svc.getFocusedWindowId()).not.toBe(id1)
    })

    it('falls back to the first surviving window when the last focused window closed', async () => {
      const svc = makeService()
      const id1 = await svc.createWindow()
      await svc.createWindow()
      grabWindowFocusHandler(1)() // lastFocused = second window
      grabWindowClosedHandler(1)()

      expect(svc.getFocusedWindowId()).toBe(id1)
    })

    it('returns null with no windows', async () => {
      const svc = makeService()
      expect(svc.getFocusedWindowId()).toBeNull()
    })

    it('focusWindow updates the last focused window and fires the event', async () => {
      const svc = makeService()
      const id1 = await svc.createWindow()
      await svc.createWindow()
      const listener = vi.fn()
      svc.onDidChangeFocusedWindow(listener)

      svc.focusWindow(id1)
      svc.focusWindow(id1) // same id → deduped

      expect(svc.getFocusedWindowId()).toBe(id1)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledWith(id1)
    })

    it('maps a focused auxiliary window back to its workspace parent', async () => {
      const svc = makeService()
      const parentId = await svc.createWindow()
      const auxiliary = (
        svc as unknown as {
          _auxiliaryWindows: { getParentWindowId(id: number): number | undefined }
        }
      )._auxiliaryWindows
      const getParent = vi.spyOn(auxiliary, 'getParentWindowId').mockReturnValue(parentId)
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValueOnce({
        id: 987_654,
        isDestroyed: () => false,
      } as never)

      expect(svc.getFocusedWindowId()).toBe(parentId)
      expect(getParent).toHaveBeenCalledWith(987_654)
    })

    it('falls back to the last focused window when an auxiliary window has no parent', async () => {
      const svc = makeService()
      await svc.createWindow()
      const id2 = await svc.createWindow()
      grabWindowFocusHandler(1)() // lastFocused = id2
      const auxiliary = (
        svc as unknown as {
          _auxiliaryWindows: { getParentWindowId(id: number): number | undefined }
        }
      )._auxiliaryWindows
      vi.spyOn(auxiliary, 'getParentWindowId').mockReturnValue(undefined)
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValueOnce({
        id: 987_654,
        isDestroyed: () => false,
      } as never)

      expect(svc.getFocusedWindowId()).toBe(id2)
    })

    it('refires the fallback top window when the last focused window closes', async () => {
      const svc = makeService()
      const id1 = await svc.createWindow()
      await svc.createWindow()
      const listener = vi.fn()
      svc.onDidChangeFocusedWindow(listener)
      grabWindowFocusHandler(1)() // lastFocused = second window

      grabWindowClosedHandler(1)()

      expect(listener).toHaveBeenCalledTimes(2)
      expect(listener).toHaveBeenLastCalledWith(id1)
    })
  })

  describe('background-mode hiding', () => {
    interface WindowMock {
      show: ReturnType<typeof vi.fn>
      showInactive: ReturnType<typeof vi.fn>
      hide: ReturnType<typeof vi.fn>
      focus: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      maximize: ReturnType<typeof vi.fn>
      webContents: { send: ReturnType<typeof vi.fn> }
      on: { mock: { calls: Array<[string, (...args: never[]) => void]> } }
    }

    function windowAt(index: number): WindowMock {
      return vi.mocked(BrowserWindow).mock.results[index]?.value as WindowMock
    }

    function closeHandlerAt(index: number): (e: { preventDefault: () => void }) => void {
      const win = windowAt(index)
      const call = win.on.mock.calls.filter(([event]) => event === 'close').at(-1)
      if (!call) throw new Error('no close handler registered')
      return call[1] as (e: { preventDefault: () => void }) => void
    }

    function withBackgroundMode(
      opts: ReturnType<typeof makeOpts>,
      onWindowHiddenByUser?: (windowId: number) => void,
    ) {
      return {
        ...opts,
        backgroundMode: {
          isActive: () => true,
          shouldHideOnClose: () => true,
          ...(onWindowHiddenByUser !== undefined ? { onWindowHiddenByUser } : {}),
        },
      }
    }

    it('turns a window close into a hide without asking the renderer', async () => {
      const lifecycle = {
        _serviceBrand: undefined,
        confirmShutdown: vi.fn().mockResolvedValue(true),
      }
      vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: lifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      const svc = makeService(withBackgroundMode(makeOpts()))
      const id = await svc.createWindow()

      closeHandlerAt(0)({ preventDefault: () => {} })

      expect(windowAt(0).hide).toHaveBeenCalledTimes(1)
      expect(lifecycle.confirmShutdown).not.toHaveBeenCalled()
      expect(svc.isWindowHidden(id)).toBe(true)
      expect(svc.getVisibleWindowCount()).toBe(0)
    })

    it('reports a user-initiated hide but not a programmatic hideWindow', async () => {
      const onWindowHiddenByUser = vi.fn()
      const svc = makeService(withBackgroundMode(makeOpts(), onWindowHiddenByUser))
      const id = await svc.createWindow()

      svc.hideWindow(id)
      expect(onWindowHiddenByUser).not.toHaveBeenCalled()

      svc.revealWindow(id)
      closeHandlerAt(0)({ preventDefault: () => {} })
      expect(onWindowHiddenByUser).toHaveBeenCalledWith(id)
    })

    it('never hides a window that is already cleared to close', async () => {
      const svc = makeService(withBackgroundMode(makeOpts()))
      await svc.createWindow()
      svc.markQuitConfirmed()

      closeHandlerAt(0)({ preventDefault: () => {} })

      expect(windowAt(0).hide).not.toHaveBeenCalled()
    })

    it('never hides while a quit confirmation is in flight', async () => {
      const gate = deferred<boolean>()
      const lifecycle = {
        _serviceBrand: undefined,
        confirmShutdown: vi.fn(() => gate.promise),
      }
      vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: lifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      const svc = makeService(withBackgroundMode(makeOpts()))
      const id = await svc.createWindow()

      const pending = svc.confirmQuit(id)
      await vi.waitFor(() => expect(lifecycle.confirmShutdown).toHaveBeenCalledTimes(1))

      const preventDefault = vi.fn()
      closeHandlerAt(0)({ preventDefault })
      expect(preventDefault).toHaveBeenCalledTimes(1)
      expect(windowAt(0).hide).not.toHaveBeenCalled()
      expect(svc.isWindowHidden(id)).toBe(false)

      gate.resolve(true)
      await expect(pending).resolves.toBe(true)
    })

    it('never hides after the quit teardown has started', async () => {
      const svc = makeService(withBackgroundMode(makeOpts()))
      await svc.createWindow()
      await svc.captureSessionForQuit()

      closeHandlerAt(0)({ preventDefault: () => {} })

      expect(windowAt(0).hide).not.toHaveBeenCalled()
    })

    it('keeps a hidden-created window invisible through every readiness signal and reveal applies its geometry', async () => {
      vi.useFakeTimers()
      try {
        const svc = makeService()
        const id = await svc.createWindow({
          hidden: true,
          uiState: {
            x: 0,
            y: 0,
            width: 1280,
            height: 800,
            isMaximized: true,
            isFullscreen: false,
            displayId: 1,
          },
        })

        expect(svc.isWindowHidden(id)).toBe(true)
        grabReadyToShowHandler()()
        grabDidFinishLoadHandler()()
        await vi.advanceTimersByTimeAsync(READY_TO_SHOW_TIMEOUT_MS + 1000)
        expect(windowAt(0).show).not.toHaveBeenCalled()
        expect(windowAt(0).showInactive).not.toHaveBeenCalled()
        expect(windowAt(0).maximize).not.toHaveBeenCalled()

        svc.revealWindow(id)

        expect(svc.isWindowHidden(id)).toBe(false)
        expect(windowAt(0).show).toHaveBeenCalledTimes(1)
        expect(windowAt(0).maximize).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('focusWindow reveals a hidden window before focusing it', async () => {
      const svc = makeService()
      const id = await svc.createWindow({ hidden: true })

      svc.focusWindow(id)

      expect(windowAt(0).show).toHaveBeenCalled()
      expect(windowAt(0).focus).toHaveBeenCalled()
      expect(svc.isWindowHidden(id)).toBe(false)
      expect(windowAt(0).show.mock.invocationCallOrder[0]).toBeLessThan(
        windowAt(0).focus.mock.invocationCallOrder[0]!,
      )
    })

    it('skips hidden windows in focus fallbacks', async () => {
      const svc = makeService()
      const firstId = await svc.createWindow()
      const secondId = await svc.createWindow()
      svc.focusWindow(secondId)

      svc.hideWindow(secondId)

      expect(svc.getFocusedWindowId()).toBe(firstId)
      svc.hideWindow(firstId)
      expect(svc.getFocusedWindowId()).toBeNull()
    })

    it('reports hidden windows with workspace names and a stable hide order', async () => {
      const svc = makeService()
      await svc.createWindow()
      const secondId = await svc.createWindow()
      const project = { folder: URI.file('/tmp/project'), name: 'project' }
      vi.mocked(WorkspaceMainService).mock.results[1]!.value.current = project

      svc.hideWindow(secondId)

      expect(svc.getHiddenWindowInfos()).toEqual([
        { id: secondId, name: 'project', hiddenSeq: expect.any(Number) },
      ])
    })

    it('temporarily shows a hidden requester for the quit prompt and hides it again on veto', async () => {
      const lifecycle = {
        _serviceBrand: undefined,
        confirmShutdown: vi.fn().mockImplementation(() => {
          // The native prompt is window-modal; it must be visible while asking.
          expect(windowAt(1).show).toHaveBeenCalled()
          return Promise.resolve(false)
        }),
      }
      vi.mocked(bootstrapWindowIpc)
        .mockImplementationOnce(() => ({
          disposable: combinedDisposable(),
          rendererLifecycle: {
            _serviceBrand: undefined,
            confirmShutdown: vi.fn().mockResolvedValue(true),
          },
          rendererSessions: {} as never,
          rendererMobileBridge: {} as never,
          rendererTriggerRunHost: {} as never,
        }))
        .mockImplementationOnce(() => ({
          disposable: combinedDisposable(),
          rendererLifecycle: lifecycle,
          rendererSessions: {} as never,
          rendererMobileBridge: {} as never,
          rendererTriggerRunHost: {} as never,
        }))
      const svc = makeService()
      await svc.createWindow()
      const requesterId = await svc.createWindow({ hidden: true })

      await expect(svc.confirmQuit(requesterId)).resolves.toBe(false)

      expect(windowAt(1).show).toHaveBeenCalledTimes(1)
      expect(windowAt(1).hide).toHaveBeenCalledTimes(1)
      // The window is still tracked as hidden so persistence never resurrects it.
      expect(svc.isWindowHidden(requesterId)).toBe(true)
    })

    it('closes a window without the renderer veto', async () => {
      const lifecycle = {
        _serviceBrand: undefined,
        confirmShutdown: vi.fn().mockResolvedValue(true),
      }
      vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: lifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      const svc = makeService()
      const id = await svc.createWindow()

      svc.closeWindowWithoutVeto(id)

      expect(windowAt(0).close).toHaveBeenCalledTimes(1)
      expect(lifecycle.confirmShutdown).not.toHaveBeenCalled()
    })

    it('does not bypass the veto while quitting or while a quit confirmation is pending', async () => {
      const gate = deferred<boolean>()
      const lifecycle = {
        _serviceBrand: undefined,
        confirmShutdown: vi.fn(() => gate.promise),
      }
      vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: lifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      const pendingSvc = makeService()
      const pendingId = await pendingSvc.createWindow()
      const pending = pendingSvc.confirmQuit(pendingId)
      await vi.waitFor(() => expect(lifecycle.confirmShutdown).toHaveBeenCalledTimes(1))

      pendingSvc.closeWindowWithoutVeto(pendingId)
      expect(windowAt(0).close).not.toHaveBeenCalled()

      gate.resolve(false)
      await expect(pending).resolves.toBe(false)
    })

    it('reveals hidden remote windows before the close veto and skips the replacement window', async () => {
      const lifecycle = {
        _serviceBrand: undefined,
        confirmShutdown: vi.fn().mockResolvedValue(true),
      }
      vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: lifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      const svc = makeService(withBackgroundMode(makeOpts()))
      await svc.createWindow({ remoteAuthority: 'myhost', hidden: true })

      await expect(svc.closeWindowsForRemoteAuthority('myhost')).resolves.toBe(true)

      expect(windowAt(0).show).toHaveBeenCalledTimes(1)
      expect(windowAt(0).show.mock.invocationCallOrder[0]).toBeLessThan(
        lifecycle.confirmShutdown.mock.invocationCallOrder[0]!,
      )
      expect(windowAt(0).close).toHaveBeenCalledTimes(1)
      // Background mode keeps the process alive, so no replacement empty window.
      expect(vi.mocked(BrowserWindow)).toHaveBeenCalledTimes(1)
    })

    it('keeps a vetoed remote window visible state intact until the user retries', async () => {
      const lifecycle = {
        _serviceBrand: undefined,
        confirmShutdown: vi.fn().mockResolvedValue(false),
      }
      vi.mocked(bootstrapWindowIpc).mockImplementationOnce(() => ({
        disposable: combinedDisposable(),
        rendererLifecycle: lifecycle,
        rendererSessions: {} as never,
        rendererMobileBridge: {} as never,
        rendererTriggerRunHost: {} as never,
      }))
      const svc = makeService(withBackgroundMode(makeOpts()))
      await svc.createWindow({ remoteAuthority: 'myhost', hidden: true })

      await expect(svc.closeWindowsForRemoteAuthority('myhost')).resolves.toBe(false)

      expect(windowAt(0).show).toHaveBeenCalledTimes(1)
      expect(windowAt(0).close).not.toHaveBeenCalled()
    })

    describe('openWindowForFolderInBackground', () => {
      it('creates a hidden window when no visible window exists', async () => {
        const svc = makeService(withBackgroundMode(makeOpts()))

        await svc.openWindowForFolderInBackground(URI.file('/tmp/phone'))

        expect(svc.getWindows()).toHaveLength(1)
        expect(svc.isWindowHidden(svc.getWindows()[0]!.id)).toBe(true)
        expect(windowAt(0).show).not.toHaveBeenCalled()
      })

      it('creates a visible window when another window is already visible', async () => {
        const svc = makeService(withBackgroundMode(makeOpts()))
        await svc.createWindow()

        await svc.openWindowForFolderInBackground(URI.file('/tmp/phone-2'))

        expect(svc.getWindows()).toHaveLength(2)
        expect(svc.isWindowHidden(svc.getWindows()[1]!.id)).toBe(false)
      })

      it('messages an already hidden target window without revealing it', async () => {
        const opts = withBackgroundMode(makeOpts())
        const addRecent = vi.fn().mockResolvedValue(undefined)
        ;(opts.appServices as { recentWorkspaces: unknown }).recentWorkspaces = { add: addRecent }
        const svc = makeService(opts)
        const folder = URI.file('/tmp/phone-ws')
        const id = await svc.createWindow({ workspace: { folder, name: 'phone-ws' } })
        const workspace = vi.mocked(WorkspaceMainService).mock.results.at(-1)?.value as {
          current: unknown
        }
        workspace.current = { folder, name: 'phone-ws' }

        svc.hideWindow(id)
        windowAt(0).show.mockClear()
        windowAt(0).focus.mockClear()

        await svc.openWindowForFolderInBackground(folder, 'session-1')

        expect(windowAt(0).show).not.toHaveBeenCalled()
        expect(windowAt(0).focus).not.toHaveBeenCalled()
        expect(windowAt(0).webContents.send).toHaveBeenCalledWith('ue:open-session', 'session-1')
        expect(svc.isWindowHidden(id)).toBe(true)
        expect(addRecent).toHaveBeenCalledTimes(1)
      })

      it('behaves like a normal open when background mode is inactive', async () => {
        const opts: ReturnType<typeof makeOpts> & {
          backgroundMode?: { isActive(): boolean; shouldHideOnClose(): boolean }
        } = makeOpts()
        opts.backgroundMode = { isActive: () => false, shouldHideOnClose: () => false }
        const svc = makeService(opts)

        await svc.openWindowForFolderInBackground(URI.file('/tmp/phone-visible'))

        expect(svc.getWindows()).toHaveLength(1)
        expect(svc.isWindowHidden(svc.getWindows()[0]!.id)).toBe(false)
      })
    })
  })
})
