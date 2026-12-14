/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  MermaidBlock — renders a ```mermaid fenced block as an SVG diagram via the
 *  lazy-loaded `mermaid` package. Tracks the active workbench colour theme so
 *  diagrams follow dark/light, and falls back to the raw code (via CodeBlock)
 *  when the diagram source has a syntax error. mermaid runs its SVG output
 *  through DOMPurify (securityLevel 'strict'), so committing it as innerHTML is safe.
 *  The interactive viewport lives in MermaidDiagram, which only mounts once the
 *  SVG is ready (so its zoom state unmounts with a streaming/failed block).
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useMemo, useState } from 'react'
import { IThemeService, isDark as isDarkScheme } from '@universe-editor/platform'
import { MermaidLoader } from '@universe-editor/mermaid-runtime'
import { CodeBlock } from '../agents/CodeBlock.js'
import { useService } from '../useService.js'
import { MermaidDiagram } from './MermaidDiagram.js'
import { useMarkdownStreaming } from './markdownStreamingContext.js'
import { extractMermaidSymbolLabels } from './mermaidLinks.js'
import type { MermaidLinkActions } from './useMermaidDocLinks.js'
import type { OpenMarkdownSymbol } from './useMarkdownSymbolLink.js'
import type { MarkdownFileLinkHandler } from './useMarkdownFileLink.js'

const EMPTY_SYMBOL_LABELS: ReadonlySet<string> = new Set()

function useIsDarkTheme(): boolean {
  const themeService = useService(IThemeService)
  const [dark, setDark] = useState(() => isDarkScheme(themeService.getColorTheme().type))
  useEffect(() => {
    const sub = themeService.onDidColorThemeChange((theme) => {
      setDark(isDarkScheme(theme.type))
    })
    return () => sub.dispose()
  }, [themeService])
  return dark
}

export function MermaidBlock({
  code,
  openFileLink,
  openSymbolLink,
  linksEnabled = true,
  line,
}: {
  readonly code: string
  readonly openFileLink?: MarkdownFileLinkHandler
  /** Shared markdown symbol navigation; undefined keeps labels plain. */
  readonly openSymbolLink?: OpenMarkdownSymbol
  /** False when the host owns link resolution (e.g. release notes). */
  readonly linksEnabled?: boolean
  /** Source line of the fence, rendered as `data-line` for preview↔source mapping. */
  readonly line?: number
}) {
  const isDark = useIsDarkTheme()
  const streaming = useMarkdownStreaming()
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const symbolLabels = useMemo(
    () => (openSymbolLink === undefined ? EMPTY_SYMBOL_LABELS : extractMermaidSymbolLabels(code)),
    [code, openSymbolLink],
  )
  const links = useMemo<MermaidLinkActions | undefined>(() => {
    if (!linksEnabled || openFileLink === undefined) return undefined
    return {
      openFile: openFileLink,
      ...(openSymbolLink === undefined
        ? {}
        : {
            openSymbol: (symbol, target) => openSymbolLink(symbol, { target }),
          }),
    }
  }, [linksEnabled, openFileLink, openSymbolLink])

  useEffect(() => {
    // Parsing and laying out a diagram per frame is the most expensive thing a
    // growing fence can do; the tail stays a code block until the message seals.
    if (streaming) {
      setSvg(null)
      return
    }
    let cancelled = false
    setFailed(false)
    void MermaidLoader.render(code, isDark ? 'dark' : 'default')
      .then((rendered) => {
        if (!cancelled) setSvg(rendered)
      })
      .catch(() => {
        if (!cancelled) {
          setSvg(null)
          setFailed(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [code, isDark, streaming])

  if (streaming || failed || svg === null) {
    return <CodeBlock code={code} lang="mermaid" {...(line !== undefined ? { line } : {})} />
  }
  return (
    <MermaidDiagram
      svg={svg}
      symbolLabels={symbolLabels}
      links={links}
      {...(line !== undefined ? { line } : {})}
    />
  )
}
