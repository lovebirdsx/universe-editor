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
import {
  MermaidLoader,
  applyMermaidSubgraphOverrides,
  parseMermaidSubgraphs,
  type MermaidSubgraphInfo,
  type MermaidSubgraphView,
} from '@universe-editor/mermaid-runtime'
import { CodeBlock } from '../agents/CodeBlock.js'
import { useService } from '../useService.js'
import { MermaidDiagram } from './MermaidDiagram.js'
import { useMarkdownStreaming } from './markdownStreamingContext.js'
import { extractMermaidSymbolLabels } from './mermaidLinks.js'
import type { MermaidLinkActions } from './useMermaidDocLinks.js'
import type { OpenMarkdownSymbol } from './useMarkdownSymbolLink.js'
import type { MarkdownFileLinkHandler } from './useMarkdownFileLink.js'

const EMPTY_SYMBOL_LABELS: ReadonlySet<string> = new Set()
const EMPTY_SUBGRAPH_OVERRIDES: ReadonlyMap<string, MermaidSubgraphView> = new Map()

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
  onSubgraphToggle,
}: {
  readonly code: string
  readonly openFileLink?: MarkdownFileLinkHandler
  /** Shared markdown symbol navigation; undefined keeps labels plain. */
  readonly openSymbolLink?: OpenMarkdownSymbol
  /** False when the host owns link resolution (e.g. release notes). */
  readonly linksEnabled?: boolean
  /** Source line of the fence, rendered as `data-line` for preview↔source mapping. */
  readonly line?: number
  /**
   * Writes a view change back to the source. Returns true when the host handled
   * it; otherwise the block keeps a local override for preview only.
   */
  readonly onSubgraphToggle?: (id: string, view: MermaidSubgraphView) => boolean
}) {
  const isDark = useIsDarkTheme()
  const streaming = useMarkdownStreaming()
  const [rendered, setRendered] = useState<{
    readonly svg: string
    readonly subgraphs: readonly MermaidSubgraphInfo[]
  } | null>(null)
  const [failed, setFailed] = useState(false)
  const [overrideState, setOverrideState] = useState<{
    readonly source: string
    readonly views: ReadonlyMap<string, MermaidSubgraphView>
  }>(() => ({ source: code, views: EMPTY_SUBGRAPH_OVERRIDES }))
  const overrides = overrideState.source === code ? overrideState.views : EMPTY_SUBGRAPH_OVERRIDES
  const effectiveCode = useMemo(
    () => (overrides.size === 0 ? code : applyMermaidSubgraphOverrides(code, overrides)),
    [code, overrides],
  )
  const symbolLabels = useMemo(
    () =>
      openSymbolLink === undefined
        ? EMPTY_SYMBOL_LABELS
        : extractMermaidSymbolLabels(effectiveCode),
    [effectiveCode, openSymbolLink],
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
  const toggleSubgraph = (id: string, view: MermaidSubgraphView): void => {
    if (onSubgraphToggle?.(id, view) === true) return
    setOverrideState((prev) => {
      const views = new Map(prev.source === code ? prev.views : EMPTY_SUBGRAPH_OVERRIDES)
      views.set(id, view)
      return { source: code, views }
    })
  }

  useEffect(() => {
    // Parsing and laying out a diagram per frame is the most expensive thing a
    // growing fence can do; the tail stays a code block until the message seals.
    if (streaming) {
      setRendered(null)
      return
    }
    let cancelled = false
    setFailed(false)
    // Snapshot the subgraph metadata with the SVG it was rendered from: while
    // the next render is in flight the old SVG must keep its old markers
    // (clearing them from newer source metadata breaks optimistic toggles).
    const renderedSubgraphs = parseMermaidSubgraphs(effectiveCode)
    void MermaidLoader.render(effectiveCode, isDark ? 'dark' : 'default')
      .then((svg) => {
        if (!cancelled) setRendered({ svg, subgraphs: renderedSubgraphs })
      })
      .catch(() => {
        if (!cancelled) {
          setRendered(null)
          setFailed(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [effectiveCode, isDark, streaming])

  if (streaming || failed || rendered === null) {
    return <CodeBlock code={code} lang="mermaid" {...(line !== undefined ? { line } : {})} />
  }
  return (
    <MermaidDiagram
      svg={rendered.svg}
      symbolLabels={symbolLabels}
      links={links}
      subgraphs={rendered.subgraphs}
      onSubgraphToggle={toggleSubgraph}
      {...(line !== undefined ? { line } : {})}
    />
  )
}
