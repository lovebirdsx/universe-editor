/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Inline Mermaid diagram: keeps the current fit-width rendering at scale 1 and
 *  adds cursor-anchored wheel zoom, drag-to-pan, double-click reset, and an
 *  expanded overlay for diagrams that need more room.
 *--------------------------------------------------------------------------------------------*/

import { useRef, useState } from 'react'
import { localize } from '@universe-editor/platform'
import { useZoomPan } from '@universe-editor/workbench-ui'
import { MermaidControls } from './MermaidControls.js'
import { MermaidOverlay } from './MermaidOverlay.js'
import { useMermaidMaxHeight } from './mermaidOptions.js'
import styles from './markdown.module.css'

export function MermaidDiagram({ svg }: { readonly svg: string }) {
  const maxHeight = useMermaidMaxHeight()
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const zoom = useZoomPan({ viewportRef, contentRef, wheelZoom: 'modifier' })
  const [expanded, setExpanded] = useState(false)

  return (
    <div className={styles['mermaidBlock']} data-testid="mermaid-diagram" data-hint-group="">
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
          style={{
            transform: `translate(${zoom.transform.x}px, ${zoom.transform.y}px) scale(${zoom.transform.scale})`,
          }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
      <MermaidControls variant="inline" zoom={zoom} onExpand={() => setExpanded(true)} />
      {expanded ? <MermaidOverlay svg={svg} onClose={() => setExpanded(false)} /> : null}
    </div>
  )
}
