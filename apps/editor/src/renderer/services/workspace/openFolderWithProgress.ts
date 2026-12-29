/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Single feedback-wrapped entry point for switching the current window to a
 *  folder (local or remote): shows the status-bar progress and records a remote
 *  connect intent while the open is in flight so the remote indicator can
 *  surface a bring-up this window started.
 *--------------------------------------------------------------------------------------------*/

import {
  localize,
  normalizeRemoteAuthority,
  ProgressLocation,
  REMOTE_SCHEME,
  type IProgressService,
  type IWorkspaceService,
  type URI,
} from '@universe-editor/platform'
import type { IRemoteConnectIntentService } from '../remote/RemoteConnectIntentService.js'

export interface IOpenFolderFeedbackServices {
  readonly progress: IProgressService
  readonly workspace: IWorkspaceService
  readonly connectIntents?: IRemoteConnectIntentService | undefined
}

export async function openFolderWithProgress(
  services: IOpenFolderFeedbackServices,
  folder: URI,
  title: string = localize('progress.openFolder', 'Opening folder…'),
): Promise<void> {
  const remoteAuthority =
    folder.scheme === REMOTE_SCHEME && folder.authority !== ''
      ? normalizeRemoteAuthority(folder.authority)
      : undefined
  if (remoteAuthority !== undefined) services.connectIntents?.begin(remoteAuthority)
  try {
    await services.progress.withProgress(
      {
        location: ProgressLocation.Window,
        title,
        source: 'workspace',
      },
      () => services.workspace.openFolder(folder),
    )
  } finally {
    if (remoteAuthority !== undefined) services.connectIntents?.end(remoteAuthority)
  }
}
