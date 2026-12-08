/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Expanded Mermaid viewer. Reuses the already-rendered SVG string and shows it
 *  fit-to-screen (identity transform) with the same zoom/pan controller as the
 *  inline diagram. Rendered into the owning window's document so auxiliary
 *  windows keep their own focus trap, listeners and stacking context.
 *--------------------------------------------------------------------------------------------*/

import { useRef, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { localize } from '@universe-editor/platform'
import {
  FocusScopeOverlay,
  useBackdropDismiss,
  useOwnerDocument,
  useZoomPan,
  useZoomViewKeyboard,
} from '@universe-editor/workbench-ui'
import { MermaidControls } from './MermaidControls.js'
import styles from './markdown.module.css'

export function MermaidOverlay({
  svg,
  onClose,
}: {
  readonly svg: string
  readonly onClose: () => void
}) {
  const ownerDocument = useOwnerDocument()
  if (!ownerDocument) return null
  return createPortal(
    <MermaidOverlayBody svg={svg} onClose={onClose} targetDocument={ownerDocument} />,
    ownerDocument.body,
  )
}

function MermaidOverlayBody({
  svg,
  onClose,
  targetDocument,
}: {
  readonly svg: string
  readonly onClose: () => void
  readonly targetDocument: Document
}) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const zoom = useZoomPan({ viewportRef: stageRef, contentRef, wheelZoom: 'always' })
  useZoomViewKeyboard({
    targetRef: panelRef,
    viewportRef: stageRef,
    zoom,
    onClose,
    enableClose: true,
  })
  const backdropHandlers = useBackdropDismiss(onClose)
  const closeOnContextMenu = (event: ReactMouseEvent<HTMLElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    onClose()
  }
  return (
    <FocusScopeOverlay visible onEscape={onClose} targetDocument={targetDocument}>
      <div
        className={styles['mermaidOverlayBackdrop']}
        data-testid="mermaid-overlay-backdrop"
        onContextMenu={closeOnContextMenu}
        {...backdropHandlers}
      />
      <div
        ref={panelRef}
        className={styles['mermaidOverlayPanel']}
        role="dialog"
        aria-modal="true"
        aria-label={localize('markdown.mermaid.diagram', 'Mermaid diagram')}
        data-renderer-dialog=""
        data-testid="mermaid-overlay"
        tabIndex={-1}
        onPointerDownCapture={() => panelRef.current?.focus({ preventScroll: true })}
        onContextMenu={closeOnContextMenu}
      >
        <div
          ref={stageRef}
          className={styles['mermaidOverlayStage']}
          data-testid="mermaid-overlay-stage"
        >
          <div
            ref={contentRef}
            className={styles['mermaidOverlayContent']}
            data-testid="mermaid-overlay-content"
            style={{
              transform: `translate(${zoom.transform.x}px, ${zoom.transform.y}px) scale(${zoom.transform.scale})`,
            }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
        <MermaidControls variant="overlay" zoom={zoom} onClose={onClose} />
      </div>
    </FocusScopeOverlay>
  )
}
