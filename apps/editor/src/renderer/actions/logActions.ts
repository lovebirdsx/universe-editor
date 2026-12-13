/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Developer log viewing and log-level commands.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  IConfigurationService,
  ConfigurationTarget,
  IEditorGroupsService,
  IInstantiationService,
  ILoggerService,
  ILayoutService,
  IOutputService,
  IQuickInputService,
  IUriIdentityService,
  IViewDescriptorService,
  IViewsService,
  LogLevel,
  MenuId,
  URI,
  ViewContainerLocation,
  localize,
  localize2,
  type IQuickPickItem,
  type EditorInput,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { ILogFilesService, type LogFileDescriptor } from '../../shared/ipc/services.js'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { openInLockAwareGroup } from '../services/editor/openInLockAwareGroup.js'
import { revealEditorInGroups } from '../services/editor/revealEditorInGroups.js'
import { invocationOpenTarget, type OpenTarget } from '../services/editor/openTarget.js'
import {
  openTargetServicesFrom,
  openUriEditor,
  type OpenTargetServices,
} from '../services/editor/openWithTarget.js'
import { OUTPUT_VIEW_ID, revealOutputPanel } from '../services/output/revealOutputPanel.js'
import { partIdForViewContainerLocation } from '../services/layout/viewContainerLocation.js'
import { IWindowFocusService } from '../services/windows/windowFocusService.js'
import { sortOutputChannelNames } from '../services/output/outputChannelSort.js'
import { IOutputModelService } from '../services/output/OutputModelService.js'

const LOG_READ_MAX_BYTES = 1024 * 1024
const EMPTY_LOG_CHANNEL = 'Logs'

interface LogFileQuickPickItem extends IQuickPickItem {
  readonly descriptor: LogFileDescriptor
}

interface LogLevelQuickPickItem extends IQuickPickItem {
  readonly level: LogLevel
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function formatTimeOfDay(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function channelNameForLog(descriptor: LogFileDescriptor): string {
  return descriptor.name
}

function activeLogChannelName(outputService: IOutputService): string | undefined {
  const ch = outputService.activeChannel
  return ch?.kind === 'log' ? ch.name : undefined
}

async function writeLogToOutput(
  logFilesService: ILogFilesService,
  outputService: IOutputService,
  layoutService: ILayoutService,
  viewsService: IViewsService,
  descriptor: LogFileDescriptor,
): Promise<void> {
  const content = await logFilesService.readLogFile(descriptor.id, LOG_READ_MAX_BYTES)
  const channelName = channelNameForLog(descriptor)
  const channel = outputService.createChannel(channelName, 'log')
  channel.clear()
  channel.append(content)
  outputService.setActiveChannel(channelName)
  revealOutputPanel(layoutService, viewsService)
}

function showNoLogs(
  outputService: IOutputService,
  layoutService: ILayoutService,
  viewsService: IViewsService,
): void {
  const channel = outputService.createChannel(EMPTY_LOG_CHANNEL)
  channel.clear()
  channel.appendLine(localize('logs.noneFound', 'No log files found.'))
  outputService.setActiveChannel(EMPTY_LOG_CHANNEL)
  revealOutputPanel(layoutService, viewsService)
}

const LOG_LEVEL_ITEMS: readonly LogLevelQuickPickItem[] = [
  { id: 'trace', label: localize('logLevel.trace', 'Trace'), level: LogLevel.Trace },
  { id: 'debug', label: localize('logLevel.debug', 'Debug'), level: LogLevel.Debug },
  { id: 'info', label: localize('logLevel.info', 'Info'), level: LogLevel.Info },
  { id: 'warning', label: localize('logLevel.warning', 'Warning'), level: LogLevel.Warning },
  { id: 'error', label: localize('logLevel.error', 'Error'), level: LogLevel.Error },
  { id: 'off', label: localize('logLevel.off', 'Off'), level: LogLevel.Off },
]

const LEVEL_TO_SETTING_VALUE: Record<LogLevel, string> = {
  [LogLevel.Off]: 'off',
  [LogLevel.Trace]: 'trace',
  [LogLevel.Debug]: 'debug',
  [LogLevel.Info]: 'info',
  [LogLevel.Warning]: 'warning',
  [LogLevel.Error]: 'error',
}

export class ShowLogsAction extends Action2 {
  static readonly ID = 'workbench.action.showLogs'

  constructor() {
    super({
      id: ShowLogsAction.ID,
      title: localize2('action.showLogs.title', 'Developer: Show Logs...'),
      category: localize2('command.category.help', 'Help'),
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const logFilesService = accessor.get(ILogFilesService)
    const quickInputService = accessor.get(IQuickInputService)
    const outputService = accessor.get(IOutputService)
    const layoutService = accessor.get(ILayoutService)
    const viewsService = accessor.get(IViewsService)
    const descriptors = await logFilesService.listLogFiles()
    if (descriptors.length === 0) {
      showNoLogs(outputService, layoutService, viewsService)
      return
    }
    const selected = await pickLogFileDescriptor(
      descriptors,
      quickInputService,
      'workbench.logs',
      localize('quickInput.logs.placeholder', 'Select a log file'),
    )
    if (!selected) return
    await writeLogToOutput(logFilesService, outputService, layoutService, viewsService, selected)
  }
}

async function pickLogFileDescriptor(
  descriptors: readonly LogFileDescriptor[],
  quickInputService: IQuickInputService,
  pickId: string,
  placeholder: string,
): Promise<LogFileDescriptor | undefined> {
  const items: LogFileQuickPickItem[] = descriptors.map((descriptor) => ({
    id: descriptor.id,
    label: descriptor.name,
    description: `${formatTimeOfDay(descriptor.modifiedTime)} - ${formatBytes(descriptor.size)}`,
    detail: descriptor.channelId,
    descriptor,
  }))
  const selected = await quickInputService.pick(items, {
    id: pickId,
    placeholder,
    matchOnDescription: true,
    matchOnDetail: true,
  })
  return selected?.descriptor
}

export class ShowOutputChannelAction extends Action2 {
  static readonly ID = 'workbench.action.showOutputChannel'

  constructor() {
    super({
      id: ShowOutputChannelAction.ID,
      title: localize2('action.showOutputChannel.title', 'Output: Show Output Channels...'),
      keybinding: { primary: 'ctrl+shift+u' },
      category: localize2('command.category.view', 'View'),
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const outputService = accessor.get(IOutputService)
    const quickInputService = accessor.get(IQuickInputService)
    const layoutService = accessor.get(ILayoutService)
    const viewsService = accessor.get(IViewsService)
    const names = outputService.channelNames.get()
    if (names.length === 0) return

    // Pin "All" first so users land on the cross-channel view by default,
    // mirroring the OutputView dropdown sort order.
    const sorted = sortOutputChannelNames(names)
    const active = outputService.activeChannelName.get()
    const items: IQuickPickItem[] = sorted.map((name) => {
      const channel = outputService.getChannel(name)
      const kindDetail =
        channel?.kind === 'log'
          ? localize('output.channel.kind.log', 'Log channel')
          : localize('output.channel.kind.output', 'Output channel')
      return {
        id: name,
        label: name,
        detail: kindDetail,
        ...(name === active ? { description: localize('output.active', 'Active') } : {}),
      }
    })
    const selected = await quickInputService.pick(items, {
      id: 'workbench.outputChannel',
      placeholder: localize(
        'quickInput.outputChannel.placeholder',
        'Select an Output channel to show',
      ),
    })
    if (!selected?.id) return
    outputService.setActiveChannel(selected.id)
    // Flush pending content so `hasContent` turns true and OutputView mounts
    // LogOutputView (registering its focusable primary) before we reveal —
    // otherwise a first-opened channel has no primary and focusView() strands
    // keyboard focus on the ViewBody fallback container.
    outputService.getChannel(selected.id)?.flushNow()
    revealOutputPanel(layoutService, viewsService)
  }
}

export class RefreshLogOutputAction extends Action2 {
  static readonly ID = 'workbench.action.refreshLogOutput'

  constructor() {
    super({
      id: RefreshLogOutputAction.ID,
      title: localize2('action.refreshLogOutput.title', 'Developer: Refresh Log Output'),
      category: localize2('command.category.help', 'Help'),
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const logFilesService = accessor.get(ILogFilesService)
    const outputService = accessor.get(IOutputService)
    const layoutService = accessor.get(ILayoutService)
    const viewsService = accessor.get(IViewsService)
    const currentName = activeLogChannelName(outputService)
    if (!currentName) return
    const descriptors = await logFilesService.listLogFiles()
    const descriptor = descriptors.find((candidate) => candidate.name === currentName)
    if (!descriptor) return
    await writeLogToOutput(logFilesService, outputService, layoutService, viewsService, descriptor)
  }
}

export class OpenActiveLogFileAction extends Action2 {
  static readonly ID = 'workbench.action.openActiveLogFile'

  constructor() {
    super({
      id: OpenActiveLogFileAction.ID,
      title: localize2('action.openActiveLogFile.title', 'Developer: Open Active Log File'),
      category: localize2('command.category.help', 'Help'),
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const services = logEditorServices(accessor)
    const outputService = accessor.get(IOutputService)
    const currentName = activeLogChannelName(outputService)
    if (!currentName) return
    const descriptors = await services.logFiles.listLogFiles()
    const descriptor = descriptors.find((candidate) => candidate.name === currentName)
    if (!descriptor) return
    await openLogDescriptorInEditor(services, descriptor)
  }
}

export class OpenLogFileAction extends Action2 {
  static readonly ID = 'workbench.action.openLogFile'

  constructor() {
    super({
      id: OpenLogFileAction.ID,
      title: localize2('action.openLogFile.title', 'Developer: Open Log File...'),
      category: localize2('command.category.help', 'Help'),
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const services = logEditorServices(accessor)
    const quickInputService = accessor.get(IQuickInputService)
    const descriptors = await services.logFiles.listLogFiles()
    if (descriptors.length === 0) return
    const descriptor = await pickLogFileDescriptor(
      descriptors,
      quickInputService,
      'workbench.openLogFile',
      localize('quickInput.openLogFile.placeholder', 'Select a log file to open in the editor'),
    )
    if (!descriptor) return
    await openLogDescriptorInEditor(services, descriptor)
  }
}

interface LogEditorServices {
  readonly logFiles: ILogFilesService
  readonly groups: IEditorGroupsService
  readonly instantiation: IInstantiationService
  readonly uriIdentity: IUriIdentityService
  readonly windowFocus: IWindowFocusService
  readonly targets: OpenTargetServices
  /** Read while the command is still synchronous (before the picker/IPC awaits). */
  readonly target: OpenTarget
}

function logEditorServices(accessor: ServicesAccessor): LogEditorServices {
  return {
    logFiles: accessor.get(ILogFilesService),
    groups: accessor.get(IEditorGroupsService),
    instantiation: accessor.get(IInstantiationService),
    uriIdentity: accessor.get(IUriIdentityService),
    windowFocus: accessor.get(IWindowFocusService),
    targets: openTargetServicesFrom(accessor),
    target: invocationOpenTarget(),
  }
}

async function openLogDescriptorInEditor(
  services: LogEditorServices,
  descriptor: LogFileDescriptor,
): Promise<void> {
  const { groups, instantiation, uriIdentity, windowFocus } = services
  const fsPath = await services.logFiles.resolveLogPath(descriptor.id)
  const uri = URI.file(fsPath)
  const createInput = (): FileEditorInput =>
    instantiation.createInstance(FileEditorInput, uri).markReadonly()

  await openUriEditor(
    services.targets,
    services.target,
    uri,
    () => {
      const isOpen = (e: EditorInput): boolean =>
        e instanceof FileEditorInput && uriIdentity.isEqual(e.resource, uri)
      if (!revealEditorInGroups(groups, isOpen, windowFocus)) {
        openInLockAwareGroup(groups, createInput(), { activate: true, pinned: true })
      }
    },
    { createInput, pinned: true },
  )
}

export class ClearOutputAction extends Action2 {
  static readonly ID = 'workbench.action.clearOutput'

  constructor() {
    super({
      id: ClearOutputAction.ID,
      title: localize2('action.clearOutput.title', 'Clear Output'),
      category: localize2('command.category.view', 'View'),
      icon: 'trash-2',
      menu: [
        {
          id: MenuId.ViewTitle,
          when: 'view == workbench.view.output.main',
          group: 'navigation',
          order: 1,
        },
      ],
      f1: true,
    })
  }

  override run(accessor: ServicesAccessor): void {
    const outputService = accessor.get(IOutputService)
    const channelName = outputService.activeChannelName.get()
    if (!channelName) return
    outputService.getChannel(channelName)?.clear()
  }
}

export class ToggleOutputAutoScrollAction extends Action2 {
  static readonly ID = 'workbench.action.toggleOutputAutoScroll'

  constructor() {
    super({
      id: ToggleOutputAutoScrollAction.ID,
      title: localize2('action.toggleOutputAutoScroll.title', 'Output: Toggle Auto Scrolling'),
      category: localize2('command.category.view', 'View'),
      f1: true,
    })
  }

  override run(accessor: ServicesAccessor): void {
    const outputModels = accessor.get(IOutputModelService)
    outputModels.setAutoScroll(!outputModels.autoScroll.get())
  }
}

export class ToggleOutputAction extends Action2 {
  static readonly ID = 'workbench.action.toggleOutput'

  constructor() {
    super({
      id: ToggleOutputAction.ID,
      title: localize2('action.toggleOutput.title', 'View: Toggle Output'),
      category: localize2('command.category.view', 'View'),
      f1: true,
    })
  }

  override run(accessor: ServicesAccessor): void {
    const layout = accessor.get(ILayoutService)
    const views = accessor.get(IViewsService)
    const viewDescriptors = accessor.get(IViewDescriptorService)
    // The Output view can be dragged out of the static Output container / Panel.
    const containerId = viewDescriptors.getViewContainerByViewId(OUTPUT_VIEW_ID)?.id
    const location =
      viewDescriptors.getViewLocationById(OUTPUT_VIEW_ID) ?? ViewContainerLocation.Panel
    const partId = partIdForViewContainerLocation(location)
    const activeId = views.getActiveViewContainerId(location)
    if (layout.getVisible(partId) && containerId !== undefined && activeId === containerId) {
      layout.setVisible(partId, false)
      return
    }
    // Focus the Output view itself (its registered focusable is the Monaco
    // editor), not just the part — otherwise arrow keys / text selection stay
    // dead until the user clicks into the log. focusView also makes the hosting
    // part visible and switches it to the runtime container.
    void layout.focusView(OUTPUT_VIEW_ID, { source: 'command' })
  }
}

export class OpenLogsFolderAction extends Action2 {
  static readonly ID = 'workbench.action.openLogsFolder'

  constructor() {
    super({
      id: OpenLogsFolderAction.ID,
      title: localize2('action.openLogsFolder.title', 'Developer: Open Logs Folder'),
      category: localize2('command.category.help', 'Help'),
      menu: { id: MenuId.MenubarHelpMenu, group: '5_tools', order: 2 },
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const logFilesService = accessor.get(ILogFilesService)
    await logFilesService.openLogsFolder()
  }
}

export class SetLogLevelAction extends Action2 {
  static readonly ID = 'workbench.action.setLogLevel'

  constructor() {
    super({
      id: SetLogLevelAction.ID,
      title: localize2('action.setLogLevel.title', 'Developer: Set Log Level...'),
      category: localize2('command.category.help', 'Help'),
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const logFilesService = accessor.get(ILogFilesService)
    const quickInputService = accessor.get(IQuickInputService)
    const loggerService = accessor.get(ILoggerService)
    const configurationService = accessor.get(IConfigurationService)
    const current = await logFilesService.getLogLevel()
    const items = LOG_LEVEL_ITEMS.map((item): LogLevelQuickPickItem => {
      if (item.level !== current) return item
      return { ...item, description: localize('logs.currentLevel', 'Current') }
    })
    const selected = await quickInputService.pick(items, {
      id: 'workbench.logLevel',
      placeholder: localize('quickInput.logLevel.placeholder', 'Select log level'),
    })
    if (!selected) return

    await logFilesService.setLogLevel(selected.level)
    loggerService.setLevel(selected.level)
    configurationService.update(
      'logging.level',
      LEVEL_TO_SETTING_VALUE[selected.level],
      ConfigurationTarget.User,
    )
    loggerService
      .createLogger({ id: 'logActions', name: 'Log Actions' })
      .info(`Log level set to ${selected.label}`)
  }
}

export class EmitTestErrorLogAction extends Action2 {
  static readonly ID = 'workbench.action.emitTestErrorLog'

  constructor() {
    super({
      id: EmitTestErrorLogAction.ID,
      title: localize2('action.emitTestErrorLog.title', 'Developer: Emit Test Error Log'),
      category: localize2('command.category.developer', 'Developer'),
      f1: true,
    })
  }

  override run(accessor: ServicesAccessor): void {
    accessor
      .get(ILoggerService)
      .createLogger({ id: 'renderer', name: 'Renderer' })
      .error('Test error log entry emitted by workbench.action.emitTestErrorLog')
  }
}
