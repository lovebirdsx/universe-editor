/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  React binding for IPendingActivityService: components subscribe to one surface.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useSyncExternalStore } from 'react'
import {
  IPendingActivityService,
  type PendingActivity,
} from '../../services/pending/pendingActivityService.js'
import { useOptionalService } from '../useService.js'

export function usePendingActivity(surfaceId: string | undefined): PendingActivity | undefined {
  const service = useOptionalService(IPendingActivityService)
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!service) return () => undefined
      const disposable = service.onDidChange(() => onStoreChange())
      return () => disposable.dispose()
    },
    [service],
  )
  const getSnapshot = useCallback(
    () => (service && surfaceId ? service.getPending(surfaceId) : undefined),
    [service, surfaceId],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
