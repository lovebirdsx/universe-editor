/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Reads and sanitizes `markdown.mermaid.maxHeight`. The setting caps the inline
 *  diagram viewport only; the expanded overlay always fits the window.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useState } from 'react'
import { IConfigurationService } from '@universe-editor/platform'
import { useOptionalService } from '../useService.js'

export const MERMAID_MAX_HEIGHT_SETTING = 'markdown.mermaid.maxHeight'

const MAX_HEIGHT_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|vh|vw|%)$/

/** Empty/invalid values mean "no limit". Only plain CSS lengths are accepted. */
export function sanitizeMermaidMaxHeight(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (value === '') return undefined
  return MAX_HEIGHT_PATTERN.test(value) ? value : undefined
}

function readMaxHeight(config: IConfigurationService | undefined): string | undefined {
  if (!config) return undefined
  try {
    return sanitizeMermaidMaxHeight(config.get<unknown>(MERMAID_MAX_HEIGHT_SETTING))
  } catch {
    return undefined
  }
}

export function useMermaidMaxHeight(): string | undefined {
  const config = useOptionalService(IConfigurationService)
  const [maxHeight, setMaxHeight] = useState(() => readMaxHeight(config))
  useEffect(() => {
    if (!config) return
    setMaxHeight(readMaxHeight(config))
    if (typeof config.onDidChangeConfiguration !== 'function') return
    const subscription = config.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(MERMAID_MAX_HEIGHT_SETTING)) {
        setMaxHeight(readMaxHeight(config))
      }
    })
    return () => subscription?.dispose()
  }, [config])
  return maxHeight
}
