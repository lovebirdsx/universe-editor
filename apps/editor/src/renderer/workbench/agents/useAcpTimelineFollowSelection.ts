/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Config switch for viewport-follow selection in the session timeline. Defaults
 *  to off so existing selection behavior stays untouched when the setting is
 *  absent (test stubs return 0/undefined for unknown keys, hence `=== true`).
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useState } from 'react'
import type { IConfigurationService } from '@universe-editor/platform'

export const TIMELINE_FOLLOW_SELECTION_CONFIG_KEY = 'acp.timeline.followSelectionOnScroll'

export function isTimelineFollowSelectionEnabled(
  config: IConfigurationService | undefined,
): boolean {
  return config?.get<boolean>(TIMELINE_FOLLOW_SELECTION_CONFIG_KEY) === true
}

export function useAcpTimelineFollowSelection(config: IConfigurationService | undefined): boolean {
  const [enabled, setEnabled] = useState(() => isTimelineFollowSelectionEnabled(config))
  useEffect(() => {
    if (config === undefined) {
      setEnabled(false)
      return
    }
    setEnabled(isTimelineFollowSelectionEnabled(config))
    const sub = config.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(TIMELINE_FOLLOW_SELECTION_CONFIG_KEY)) {
        setEnabled(isTimelineFollowSelectionEnabled(config))
      }
    })
    return () => sub.dispose()
  }, [config])
  return enabled
}
