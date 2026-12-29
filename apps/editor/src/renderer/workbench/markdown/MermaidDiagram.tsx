/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Inline Mermaid diagram: keeps the current fit-width rendering at scale 1 and
 *  adds cursor-anchored wheel zoom, drag-to-pan, double-click reset, and an
 *  expanded overlay for diagrams that need more room.
 *--------------------------------------------------------------------------------------------*/

import { useRef } from 'react'
import { localize } from '@universe-editor/platform'
import type { MermaidSubgraphInfo, MermaidSubgraphView } from '@universe-editor/mermaid-runtime'
import { useZoomPan, type ZoomTransform } from '@universe-editor/workbench-ui'
import { MermaidControls } from './MermaidControls.js'
import { MermaidOverlay } from './MermaidOverlay.js'
import { useMermaidMaxHeight } from './mermaidOptions.js'
import { useMermaidDocLinks, type MermaidLinkActions } from './useMermaidDocLinks.js'
import { useMermaidSubgraphToggles } from './useMermaidSubgraphToggles.js'
import { useMermaidSvgContent } from './useMermaidSvgContent.js'
import styles from './markdown.module.css'

export function MermaidDiagram({
  svg,
  symbolLabels,
  links,
  subgraphs,
  onSubgraphToggle,
  line,
  expanded,
  onExpand,
  onClose,
  initialTransform,
  onTransformChange,
  overlayInitialTransform,
  onOverlayTransformChange,
  overlayAutoFocus,
  overlayRestored,
}: {
  readonly svg: string
  readonly symbolLabels: ReadonlySet<string>
  readonly links: MermaidLinkActions | undefined
  readonly subgraphs: readonly MermaidSubgraphInfo[]
  readonly onSubgraphToggle: (id: string, view: MermaidSubgraphView) => void
  /** Source line of the fence, rendered as `data-line` for preview↔source mapping. */
  readonly line?: number
  readonly expanded: boolean
  readonly onExpand: () => void
  readonly onClose: () => void
  readonly initialTransform?: ZoomTransform | undefined
  readonly onTransformChange?: ((transform: ZoomTransform) => void) | undefined
  readonly overlayInitialTransform?: ZoomTransform | undefined
  readonly onOverlayTransformChange?: ((transform: ZoomTransform) => void) | undefined
  readonly overlayAutoFocus?: boolean | undefined
  readonly overlayRestored?: boolean | undefined
}) {
  const maxHeight = useMermaidMaxHeight()
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const zoom = useZoomPan({
    viewportRef,
    contentRef,
    wheelZoom: 'modifier',
    initialTransform,
    onTransformChange,
  })
  useMermaidSvgContent(contentRef, svg)
  const docLinks = useMermaidDocLinks({
    contentRef,
    svg,
    symbolLabels,
    linkClass: styles['mermaidRef'] ?? '',
    actions: links,
    onSubgraphToggle,
  })
  // Declared after useMermaidDocLinks so the SVG entry pass has run first.
  useMermaidSubgraphToggles(contentRef, svg, subgraphs)

  return (
    <div
      className={styles['mermaidBlock']}
      data-testid="mermaid-diagram"
      data-hint-group=""
      data-md-block-click-ignore=""
      {...(line !== undefined ? { 'data-line': line } : {})}
    >
      <div
        ref={viewportRef}
        className={styles['mermaidViewport']}
        data-testid="mermaid-viewport"
        role="group"
        aria-label={localize('markdown.mermaid.diagram', 'Mermaid diagram')}
        tabIndex={0}
        style={maxHeight !== undefined ? { maxHeight } : undefined}
      >
        <div
          ref={contentRef}
          className={styles['mermaidContent']}
          data-testid="mermaid-content"
          onClick={docLinks.onClick}
          onKeyDown={docLinks.onKeyDown}
          onPointerDown={docLinks.onPointerDown}
          style={{
            transform: `translate(${zoom.transform.x}px, ${zoom.transform.y}px) scale(${zoom.transform.scale})`,
          }}
        />
      </div>
      <MermaidControls variant="inline" zoom={zoom} onExpand={onExpand} />
      {expanded ? (
        <MermaidOverlay
          svg={svg}
          symbolLabels={symbolLabels}
          links={links}
          subgraphs={subgraphs}
          onSubgraphToggle={onSubgraphToggle}
          onClose={onClose}
          {...(overlayAutoFocus !== undefined ? { autoFocus: overlayAutoFocus } : {})}
          {...(overlayRestored === true ? { returnFocusRef: viewportRef } : {})}
          fallbackFocusRef={viewportRef}
          {...(overlayInitialTransform !== undefined
            ? { initialTransform: overlayInitialTransform }
            : {})}
          {...(onOverlayTransformChange !== undefined
            ? { onTransformChange: onOverlayTransformChange }
            : {})}
        />
      ) : null}
    </div>
  )
}
