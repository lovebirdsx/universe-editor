/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  One switch for the opt-in rich-Markdown prompt input and the matching user
 *  message rendering. Defaults to off so the Monaco prompt path stays untouched
 *  when the setting is absent (unit-test stubs return 0 for unknown keys, hence
 *  the strict `=== true` check).
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useState } from 'react'
import type { IConfigurationService } from '@universe-editor/platform'

export const RICH_MARKDOWN_CONFIG_KEY = 'acp.prompt.richMarkdown.enabled'

export function isAcpRichMarkdownEnabled(config: IConfigurationService | undefined): boolean {
  return config?.get<boolean>(RICH_MARKDOWN_CONFIG_KEY) === true
}

export function useAcpRichMarkdownEnabled(config: IConfigurationService | undefined): boolean {
  const [enabled, setEnabled] = useState(() => isAcpRichMarkdownEnabled(config))
  useEffect(() => {
    if (config === undefined) {
      setEnabled(false)
      return
    }
    setEnabled(isAcpRichMarkdownEnabled(config))
    const sub = config.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(RICH_MARKDOWN_CONFIG_KEY)) {
        setEnabled(isAcpRichMarkdownEnabled(config))
      }
    })
    return () => sub.dispose()
  }, [config])
  return enabled
}
