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

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { IThemeService, isDark as isDarkScheme } from '@universe-editor/platform'
import {
  MermaidLoader,
  applyMermaidSubgraphOverrides,
  parseMermaidSubgraphs,
  type MermaidSubgraphInfo,
  type MermaidSubgraphView,
} from '@universe-editor/mermaid-runtime'
import { IDENTITY_ZOOM, isIdentityZoom, type ZoomTransform } from '@universe-editor/workbench-ui'
import { CodeBlock } from '../agents/CodeBlock.js'
import { useService } from '../useService.js'
import { MermaidDiagram } from './MermaidDiagram.js'
import { useMarkdownStreaming } from './markdownStreamingContext.js'
import {
  mermaidViewStateKey,
  useMermaidOverlayAutoFocus,
  useMermaidViewStateScope,
} from './mermaidViewStateContext.js'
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
  const scope = useMermaidViewStateScope()
  const [persistence] = useState(() => {
    if (scope === null) return undefined
    const key = mermaidViewStateKey(scope.path)
    return { store: scope.store, key, snapshot: scope.store.read(key, code) }
  })
  const restored = persistence?.snapshot
  const [rendered, setRendered] = useState<{
    readonly svg: string
    readonly subgraphs: readonly MermaidSubgraphInfo[]
  } | null>(null)
  const [failed, setFailed] = useState(false)
  const [overrideState, setOverrideState] = useState<{
    readonly source: string
    readonly views: ReadonlyMap<string, MermaidSubgraphView>
  }>(() => ({
    source: code,
    views:
      restored === undefined
        ? EMPTY_SUBGRAPH_OVERRIDES
        : new Map(restored.subgraphs.map(({ id, view }) => [id, view])),
  }))
  const overrideStateRef = useRef(overrideState)
  overrideStateRef.current = overrideState
  const inlineTransformRef = useRef<ZoomTransform>(restored?.inline ?? IDENTITY_ZOOM)
  const overlayInitialTransformRef = useRef<ZoomTransform>(restored?.overlay ?? IDENTITY_ZOOM)
  const overlayTransformRef = useRef<ZoomTransform | undefined>(
    restored?.expanded === true ? (restored.overlay ?? IDENTITY_ZOOM) : undefined,
  )
  const [expanded, setExpanded] = useState(() => restored?.expanded ?? false)
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const [overlayRestored, setOverlayRestored] = useState(() => restored?.expanded === true)
  const autoFocusRestoredOverlay = useMermaidOverlayAutoFocus()
  const codeRef = useRef(code)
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
  const currentOverrides = (): ReadonlyMap<string, MermaidSubgraphView> =>
    overrideStateRef.current.source === code
      ? overrideStateRef.current.views
      : EMPTY_SUBGRAPH_OVERRIDES

  const writeViewState = (
    withOverrides: ReadonlyMap<string, MermaidSubgraphView> = currentOverrides(),
    expandedValue: boolean = expandedRef.current,
    overlayValue: ZoomTransform | undefined = expandedValue
      ? overlayTransformRef.current
      : undefined,
  ): void => {
    if (persistence === undefined) return
    const snapshot = {
      source: code,
      inline: inlineTransformRef.current,
      expanded: expandedValue,
      ...(expandedValue && overlayValue !== undefined ? { overlay: overlayValue } : {}),
      subgraphs: Array.from(withOverrides, ([id, view]) => ({ id, view })),
    }
    if (!snapshot.expanded && snapshot.subgraphs.length === 0 && isIdentityZoom(snapshot.inline)) {
      persistence.store.delete(persistence.key)
      return
    }
    persistence.store.write(persistence.key, snapshot)
  }

  const toggleSubgraph = (id: string, view: MermaidSubgraphView): void => {
    if (onSubgraphToggle?.(id, view) === true) return
    const views = new Map(currentOverrides())
    views.set(id, view)
    const next = { source: code, views }
    overrideStateRef.current = next
    setOverrideState(next)
    writeViewState(views)
  }

  const onInlineTransformChange = (transform: ZoomTransform): void => {
    inlineTransformRef.current = transform
    writeViewState()
  }

  const onOverlayTransformChange = (transform: ZoomTransform): void => {
    if (!expandedRef.current) return
    overlayTransformRef.current = transform
    writeViewState()
  }

  const onExpand = (): void => {
    overlayInitialTransformRef.current = IDENTITY_ZOOM
    overlayTransformRef.current = IDENTITY_ZOOM
    expandedRef.current = true
    setOverlayRestored(false)
    setExpanded(true)
    writeViewState(currentOverrides(), true, IDENTITY_ZOOM)
  }

  const onClose = (): void => {
    expandedRef.current = false
    overlayTransformRef.current = undefined
    overlayInitialTransformRef.current = IDENTITY_ZOOM
    setOverlayRestored(false)
    setExpanded(false)
    writeViewState(currentOverrides(), false, undefined)
  }

  useEffect(() => {
    if (codeRef.current === code) return
    codeRef.current = code
    // Invalidate a snapshot saved for the previous source without touching the
    // transform the user is currently looking at; the next user action writes
    // the new source explicitly.
    persistence?.store.read(persistence.key, code)
  }, [code, persistence])

  useLayoutEffect(() => {
    if (!expanded || streaming || failed || rendered === null) return
    return persistence?.store.markExpandedMounted()
  }, [expanded, failed, persistence, rendered, streaming])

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
      expanded={expanded}
      onExpand={onExpand}
      onClose={onClose}
      initialTransform={inlineTransformRef.current}
      onTransformChange={onInlineTransformChange}
      overlayInitialTransform={overlayInitialTransformRef.current}
      onOverlayTransformChange={onOverlayTransformChange}
      overlayAutoFocus={!overlayRestored || autoFocusRestoredOverlay}
      overlayRestored={overlayRestored}
      {...(line !== undefined ? { line } : {})}
    />
  )
}
