/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Extension management commands: install a local `.vsix`, uninstall an installed
 *  extension. The heavy lifting (download-free extract + registry) lives in the
 *  main-process IExtensionManagementService; these are thin command wrappers.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  ICommandService,
  IDialogService,
  IFileDialogService,
  ILayoutService,
  INotificationService,
  IProgressService,
  IQuickInputService,
  ProgressLocation,
  Severity,
  localize,
  localize2,
  type IQuickPickItem,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { IExtensionManagementService } from '../../shared/ipc/extensionManagementService.js'
import { notifyActionError } from '../services/pending/pendingActivityService.js'
import {
  IExtensionEnablementService,
  EnablementState,
} from '../services/extensions/ExtensionEnablementService.js'
import { IExtensionHostClientService } from '../services/extensions/ExtensionHostClientService.js'
import { IExtensionsWorkbenchService } from '../services/extensionsWorkbench/ExtensionsWorkbenchService.js'
import { EXTENSIONS_HAS_UPDATES_KEY } from '../services/extensionsWorkbench/extensionsViewIds.js'

const CATEGORY = localize2('command.category.extensions', 'Extensions')

export class ShowExtensionsAction extends Action2 {
  static readonly ID = 'workbench.extensions.action.showExtensions'
  constructor() {
    super({
      id: ShowExtensionsAction.ID,
      title: localize2('action.extensions.show', 'Show Installed Extensions'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    // focusView (not openViewContainer) so re-running this while the extensions
    // container is already active still moves keyboard focus into the view.
    await accessor
      .get(ILayoutService)
      .focusView('workbench.view.extensions.main', { source: 'command' })
  }
}

export class InstallExtensionFromVsixAction extends Action2 {
  static readonly ID = 'workbench.extensions.action.installFromVSIX'
  constructor() {
    super({
      id: InstallExtensionFromVsixAction.ID,
      title: localize2('action.extensions.installFromVSIX', 'Install from VSIX…'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    // Snapshot every service synchronously — the accessor is invalid after the
    // first await (see the async-accessor invalidation guard).
    const fileDialog = accessor.get(IFileDialogService)
    const management = accessor.get(IExtensionManagementService)
    const notification = accessor.get(INotificationService)
    const progress = accessor.get(IProgressService)

    const picked = (
      await fileDialog.showOpenDialog({
        title: localize('action.extensions.installFromVSIX.title', 'Install from VSIX'),
        canSelectFiles: true,
        canSelectFolders: false,
        openLabel: localize('action.extensions.installFromVSIX.open', 'Install'),
      })
    )?.[0]
    if (!picked) return

    // 本机路径，不随远端工作区变化：VSIX 由本机文件对话框选择。
    const vsixPath = picked.fsPath
    if (!/\.vsix$/i.test(vsixPath)) {
      notification.notify({
        severity: Severity.Error,
        message: localize(
          'action.extensions.installFromVSIX.notVsix',
          'The selected file is not a .vsix package.',
        ),
      })
      return
    }

    try {
      const file = vsixPath.split(/[\\/]/).pop() || vsixPath
      const local = await progress.withProgress(
        {
          location: ProgressLocation.Window,
          title: localize('action.extensions.installFromVSIX.progress', 'Installing {file}…', {
            file,
          }),
          source: 'extensions',
        },
        () => management.installVSIX(vsixPath),
      )
      notification.notify({
        severity: Severity.Info,
        message: localize(
          'action.extensions.installFromVSIX.done',
          'Installed extension "{name}" ({version}).',
          {
            name: local.manifest.displayName ?? local.identifier,
            version: local.version,
          },
        ),
      })
    } catch (err) {
      notification.notify({
        severity: Severity.Error,
        message: localize(
          'action.extensions.installFromVSIX.failed',
          'Failed to install extension: {error}',
          { error: (err as Error).message },
        ),
      })
    }
  }
}

export class UninstallExtensionAction extends Action2 {
  static readonly ID = 'workbench.extensions.action.uninstall'
  constructor() {
    super({
      id: UninstallExtensionAction.ID,
      title: localize2('action.extensions.uninstall', 'Uninstall Extension…'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const quickInput = accessor.get(IQuickInputService)
    const management = accessor.get(IExtensionManagementService)
    const dialog = accessor.get(IDialogService)
    const notification = accessor.get(INotificationService)

    const installed = await management.getInstalled()
    if (installed.length === 0) {
      notification.notify({
        severity: Severity.Info,
        message: localize('action.extensions.uninstall.none', 'No user extensions are installed.'),
      })
      return
    }

    const items: (IQuickPickItem & { identifier: string })[] = installed.map((ext) => ({
      id: ext.identifier,
      identifier: ext.identifier,
      label: ext.manifest.displayName ?? ext.identifier,
      description: `${ext.identifier} · ${ext.version}`,
    }))

    const picked = await quickInput.pick(items, {
      id: 'extensions.uninstall',
      placeholder: localize(
        'action.extensions.uninstall.placeholder',
        'Select an extension to uninstall',
      ),
      matchOnDescription: true,
    })
    if (!picked) return

    const confirmed = await dialog.confirm({
      type: 'warning',
      message: localize('action.extensions.uninstall.confirm', 'Uninstall "{name}"?', {
        name: picked.label,
      }),
      primaryButton: localize('action.extensions.uninstall.confirm.yes', 'Uninstall'),
      cancelButton: localize('common.cancel', 'Cancel'),
    })
    if (!confirmed.confirmed) return

    try {
      await management.uninstall(picked.identifier)
      notification.notify({
        severity: Severity.Info,
        message: localize('action.extensions.uninstall.done', 'Uninstalled "{name}".', {
          name: picked.label,
        }),
      })
    } catch (err) {
      notification.notify({
        severity: Severity.Error,
        message: localize(
          'action.extensions.uninstall.failed',
          'Failed to uninstall extension: {error}',
          { error: (err as Error).message },
        ),
      })
    }
  }
}

export class CheckForExtensionUpdatesAction extends Action2 {
  static readonly ID = 'workbench.extensions.action.checkForUpdates'
  constructor() {
    super({
      id: CheckForExtensionUpdatesAction.ID,
      title: localize2('action.extensions.checkForUpdates', 'Check for Extension Updates'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    // Snapshot before the first await — the accessor is invalid afterwards.
    const workbench = accessor.get(IExtensionsWorkbenchService)
    // Report only: installing here would silently replace every extension the
    // moment the command is run. The result (and its "Update All" button) comes
    // back through the facade's notification.
    await workbench.checkForUpdates({ explicit: true })
  }
}

export class UpdateAllExtensionsAction extends Action2 {
  static readonly ID = 'workbench.extensions.action.updateAll'
  constructor() {
    super({
      id: UpdateAllExtensionsAction.ID,
      title: localize2('action.extensions.updateAll', 'Update All Extensions'),
      category: CATEGORY,
      icon: 'cloud-download',
      // Only offered while something is actually pending — the same count the
      // activity-bar badge shows.
      precondition: EXTENSIONS_HAS_UPDATES_KEY,
      f1: true,
      // The view entry lives in the Extensions title-bar `…` menu
      // (ExtensionsViewToolbar); this command keeps the palette entry.
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    // Snapshot before the first await — the accessor is invalid afterwards.
    const workbench = accessor.get(IExtensionsWorkbenchService)
    await workbench.updateAll()
  }
}

export class RestartExtensionHostAction extends Action2 {
  static readonly ID = 'workbench.action.restartExtensionHost'
  constructor() {
    super({
      id: RestartExtensionHostAction.ID,
      title: localize2('action.extensions.restartHost', 'Restart Extension Host'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    // Snapshot before the first await — the accessor is invalid afterwards.
    const client = accessor.get(IExtensionHostClientService)
    const notifications = accessor.get(INotificationService)
    const commands = accessor.get(ICommandService)
    const progress = accessor.get(IProgressService)
    // refreshExtensions() is the public restart primitive (stop → start →
    // re-translate → replay activation), shared with crash / trust-revocation /
    // enablement restarts. This command is its fourth, manual entry — useful to
    // every user (a wedged extension self-service), not only ext-dev.
    try {
      await progress.withProgress(
        {
          location: ProgressLocation.Window,
          title: localize('progress.restartExtensionHost', 'Restarting extension host…'),
          source: 'extensions',
        },
        () => client.refreshExtensions(),
      )
    } catch (err) {
      notifyActionError(
        notifications,
        localize('action.extensions.restartHost.failed', 'Failed to restart the extension host'),
        err,
        () => void commands.executeCommand(RestartExtensionHostAction.ID),
      )
      return
    }
    // A host restart fixes extension code, but renderer-held state that the host
    // seeded (context keys, decorations, panels) only resets with the window. Offer
    // the follow-up instead of reloading for the user: a reload discards unsaved
    // edits, so it must stay their call.
    notifications.notify({
      severity: Severity.Info,
      message: localize(
        'action.extensions.restartHost.restarted',
        'Extension host restarted. Reload the window if something still behaves as it did before.',
      ),
      actions: [
        {
          label: localize('action.extensions.restartHost.reloadWindow', 'Reload Window'),
          run: () => {
            void commands.executeCommand('workbench.action.reloadWindow')
          },
        },
      ],
    })
  }
}

/** A pickable extension with its current enablement state. */
interface IEnablementPickContext {
  management: IExtensionManagementService
  enablement: IExtensionEnablementService
  quickInput: IQuickInputService
  notification: INotificationService
}

/**
 * Prompt for an installed / built-in extension whose current enablement matches
 * `wantEnabled`, then apply `target`. Shared by the four enable/disable commands.
 */
async function pickAndSetEnablement(
  ctx: IEnablementPickContext,
  opts: {
    wantEnabled: boolean
    target: EnablementState
    placeholder: string
    emptyMessage: string
  },
): Promise<void> {
  const all = [
    ...(await ctx.management.listBuiltinExtensions()),
    ...(await ctx.management.getInstalled()),
  ]
  const withState = await Promise.all(
    all.map(async (ext) => ({
      ext,
      state: await ctx.enablement.getEnablementState(ext.identifier),
    })),
  )
  const isEnabled = (s: EnablementState): boolean =>
    s === EnablementState.EnabledGlobally || s === EnablementState.EnabledWorkspace
  const candidates = withState.filter(({ state }) => isEnabled(state) === opts.wantEnabled)

  if (candidates.length === 0) {
    ctx.notification.notify({ severity: Severity.Info, message: opts.emptyMessage })
    return
  }

  const items: (IQuickPickItem & { identifier: string })[] = candidates.map(({ ext }) => ({
    id: ext.identifier,
    identifier: ext.identifier,
    label: ext.manifest.displayName ?? ext.identifier,
    description: `${ext.identifier} · ${ext.version}`,
  }))

  const picked = await ctx.quickInput.pick(items, {
    id: 'extensions.enablement',
    placeholder: opts.placeholder,
    matchOnDescription: true,
  })
  if (!picked) return

  await ctx.enablement.setEnablement(picked.identifier, opts.target)
}

function enablementContext(accessor: ServicesAccessor): IEnablementPickContext {
  return {
    management: accessor.get(IExtensionManagementService),
    enablement: accessor.get(IExtensionEnablementService),
    quickInput: accessor.get(IQuickInputService),
    notification: accessor.get(INotificationService),
  }
}

export class EnableExtensionGloballyAction extends Action2 {
  static readonly ID = 'extensions.enableGlobally'
  constructor() {
    super({
      id: EnableExtensionGloballyAction.ID,
      title: localize2('action.extensions.enableGlobally', 'Enable Extension'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    await pickAndSetEnablement(enablementContext(accessor), {
      wantEnabled: false,
      target: EnablementState.EnabledGlobally,
      placeholder: localize(
        'action.extensions.enable.placeholder',
        'Select an extension to enable',
      ),
      emptyMessage: localize('action.extensions.enable.none', 'No disabled extensions.'),
    })
  }
}

export class DisableExtensionGloballyAction extends Action2 {
  static readonly ID = 'extensions.disableGlobally'
  constructor() {
    super({
      id: DisableExtensionGloballyAction.ID,
      title: localize2('action.extensions.disableGlobally', 'Disable Extension'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    await pickAndSetEnablement(enablementContext(accessor), {
      wantEnabled: true,
      target: EnablementState.DisabledGlobally,
      placeholder: localize(
        'action.extensions.disable.placeholder',
        'Select an extension to disable',
      ),
      emptyMessage: localize('action.extensions.disable.none', 'No enabled extensions.'),
    })
  }
}

export class EnableExtensionForWorkspaceAction extends Action2 {
  static readonly ID = 'extensions.enableForWorkspace'
  constructor() {
    super({
      id: EnableExtensionForWorkspaceAction.ID,
      title: localize2('action.extensions.enableForWorkspace', 'Enable Extension (Workspace)'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const ctx = enablementContext(accessor)
    if (!ctx.enablement.hasWorkspace()) {
      ctx.notification.notify({
        severity: Severity.Info,
        message: localize(
          'action.extensions.workspace.none',
          'Open a folder to change workspace enablement.',
        ),
      })
      return
    }
    await pickAndSetEnablement(ctx, {
      wantEnabled: false,
      target: EnablementState.EnabledWorkspace,
      placeholder: localize(
        'action.extensions.enableWorkspace.placeholder',
        'Select an extension to enable for this workspace',
      ),
      emptyMessage: localize('action.extensions.enable.none', 'No disabled extensions.'),
    })
  }
}

export class DisableExtensionForWorkspaceAction extends Action2 {
  static readonly ID = 'extensions.disableForWorkspace'
  constructor() {
    super({
      id: DisableExtensionForWorkspaceAction.ID,
      title: localize2('action.extensions.disableForWorkspace', 'Disable Extension (Workspace)'),
      category: CATEGORY,
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const ctx = enablementContext(accessor)
    if (!ctx.enablement.hasWorkspace()) {
      ctx.notification.notify({
        severity: Severity.Info,
        message: localize(
          'action.extensions.workspace.none',
          'Open a folder to change workspace enablement.',
        ),
      })
      return
    }
    await pickAndSetEnablement(ctx, {
      wantEnabled: true,
      target: EnablementState.DisabledWorkspace,
      placeholder: localize(
        'action.extensions.disableWorkspace.placeholder',
        'Select an extension to disable for this workspace',
      ),
      emptyMessage: localize('action.extensions.disable.none', 'No enabled extensions.'),
    })
  }
}
