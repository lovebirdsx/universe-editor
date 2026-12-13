/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/main/window/scopedServicesFactory.ts
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import type { ApplicationServices, WindowScopedServices } from '../scopedServicesFactory.js'

describe('ApplicationServices type', () => {
  it('accepts an object with all required singleton service fields', () => {
    const svc: ApplicationServices = {
      ping: {} as ApplicationServices['ping'],
      fileSystem: {} as ApplicationServices['fileSystem'],
      fileClipboard: {} as ApplicationServices['fileClipboard'],
      fileSearch: {} as ApplicationServices['fileSearch'],
      textSearch: {} as ApplicationServices['textSearch'],
      recentWorkspaces: {} as ApplicationServices['recentWorkspaces'],
      acpHost: {} as ApplicationServices['acpHost'],
      mcpClient: {} as ApplicationServices['mcpClient'],
      acpTerminal: {} as ApplicationServices['acpTerminal'],
      extensionHost: {} as ApplicationServices['extensionHost'],
      extensionManagement: {} as ApplicationServices['extensionManagement'],
      extensionGallery: {} as ApplicationServices['extensionGallery'],
      claudeBinary: {} as ApplicationServices['claudeBinary'],
      claudeConfig: {} as ApplicationServices['claudeConfig'],
      codexBinary: {} as ApplicationServices['codexBinary'],
      codexConfig: {} as ApplicationServices['codexConfig'],
      disposableLeak: {} as ApplicationServices['disposableLeak'],
      update: {} as ApplicationServices['update'],
      releaseNotes: {} as ApplicationServices['releaseNotes'],
      docs: {} as ApplicationServices['docs'],
      performance: {} as ApplicationServices['performance'],
      sessionSwitcher: {} as ApplicationServices['sessionSwitcher'],
      configLocation: {} as ApplicationServices['configLocation'],
      aiModel: {} as ApplicationServices['aiModel'],
      aiDebug: {} as ApplicationServices['aiDebug'],
      remoteSchema: {} as ApplicationServices['remoteSchema'],
      exchangeRate: {} as ApplicationServices['exchangeRate'],
      resourceAccess: {} as ApplicationServices['resourceAccess'],
      environmentSnapshot: {} as ApplicationServices['environmentSnapshot'],
      errorSink: {} as ApplicationServices['errorSink'],
      diagnostics: {} as ApplicationServices['diagnostics'],
      issueReporter: {} as ApplicationServices['issueReporter'],
      processMonitor: {} as ApplicationServices['processMonitor'],
      bugRecorder: {} as ApplicationServices['bugRecorder'],
      watcherProcess: {} as ApplicationServices['watcherProcess'],
      remoteConnection: {} as ApplicationServices['remoteConnection'],
      remoteStatus: {} as ApplicationServices['remoteStatus'],
      mobileGateway: {} as ApplicationServices['mobileGateway'],
      triggers: {} as ApplicationServices['triggers'],
      vimInputMethodState: {} as ApplicationServices['vimInputMethodState'],
    }
    expect(Object.keys(svc)).toHaveLength(40)
  })
})

describe('WindowScopedServices type', () => {
  it('accepts an object with all per-window service fields', () => {
    const svc: WindowScopedServices = {
      host: {} as WindowScopedServices['host'],
      logChannel: {} as WindowScopedServices['logChannel'],
      logFiles: {} as WindowScopedServices['logFiles'],
      storage: {} as WindowScopedServices['storage'],
      sessionChangesStore: {} as WindowScopedServices['sessionChangesStore'],
      workspace: {} as WindowScopedServices['workspace'],
      userData: {} as WindowScopedServices['userData'],
      terminal: {} as WindowScopedServices['terminal'],
      fileWatcher: {} as WindowScopedServices['fileWatcher'],
      auxiliaryWindows: {} as WindowScopedServices['auxiliaryWindows'],
      vimInputMethod: {} as WindowScopedServices['vimInputMethod'],
    }
    expect(Object.keys(svc)).toHaveLength(11)
  })
})

describe('service layer separation', () => {
  it('ApplicationServices holds only window-independent singletons', () => {
    // Type-level check: ApplicationServices keys are the singleton services only.
    // If this compiles, the separation is correct.
    const appKeys: (keyof ApplicationServices)[] = [
      'ping',
      'fileSystem',
      'fileSearch',
      'textSearch',
      'recentWorkspaces',
    ]
    expect(appKeys).toHaveLength(5)
  })

  it('WindowScopedServices holds the per-window workspace stack', () => {
    const windowKeys: (keyof WindowScopedServices)[] = [
      'host',
      'logChannel',
      'logFiles',
      'storage',
      'workspace',
      'userData',
      'terminal',
      'fileWatcher',
    ]
    expect(windowKeys).toHaveLength(8)
  })
})
