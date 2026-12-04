/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Toolbar shared by the inline Mermaid viewport and the expanded overlay.
 *--------------------------------------------------------------------------------------------*/

import { Maximize2, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import type { UseZoomPanResult } from '@universe-editor/workbench-ui'
import styles from './markdown.module.css'

export interface MermaidControlsProps {
  readonly variant: 'inline' | 'overlay'
  readonly zoom: UseZoomPanResult
  readonly onExpand?: (() => void) | undefined
  readonly onClose?: (() => void) | undefined
}

export function MermaidControls({ variant, zoom, onExpand, onClose }: MermaidControlsProps) {
  const resetLabel =
    variant === 'overlay'
      ? localize('markdown.mermaid.fitScreen', 'Fit to screen')
      : localize('markdown.mermaid.fitWidth', 'Fit width')
  const zoomOutLabel = localize('markdown.mermaid.zoomOut', 'Zoom out')
  const zoomInLabel = localize('markdown.mermaid.zoomIn', 'Zoom in')
  const expandLabel = localize('markdown.mermaid.expand', 'Expand')
  const closeLabel = localize('markdown.mermaid.close', 'Close')
  // Inline buttons also advertise the keys the `f` hint mode overlays on them.
  const hintKeys = variant === 'inline'
  return (
    <div className={styles['mermaidControls']} data-testid={`mermaid-controls-${variant}`}>
      {variant === 'overlay' && onClose !== undefined ? (
        <button
          type="button"
          className={styles['mermaidControlButton']}
          data-tooltip={`${closeLabel} (q)`}
          aria-label={closeLabel}
          aria-keyshortcuts="q Escape"
          onClick={onClose}
          data-testid="mermaid-close"
        >
          <X size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      ) : null}
      <button
        type="button"
        className={styles['mermaidControlButton']}
        data-tooltip={`${zoomOutLabel} (o)`}
        aria-label={zoomOutLabel}
        aria-keyshortcuts="o -"
        data-hint-keys={hintKeys ? 'o,-' : undefined}
        onClick={zoom.zoomOut}
        disabled={!zoom.canZoomOut}
        data-testid={`mermaid-zoom-out-${variant}`}
      >
        <ZoomOut size={14} strokeWidth={2} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles['mermaidControlButton']}
        data-tooltip={`${zoomInLabel} (i)`}
        aria-label={zoomInLabel}
        aria-keyshortcuts="i + ="
        data-hint-keys={hintKeys ? 'i,+,=' : undefined}
        onClick={zoom.zoomIn}
        disabled={!zoom.canZoomIn}
        data-testid={`mermaid-zoom-in-${variant}`}
      >
        <ZoomIn size={14} strokeWidth={2} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles['mermaidControlButton']}
        data-tooltip={`${resetLabel} (r)`}
        aria-label={resetLabel}
        aria-keyshortcuts="r 0"
        data-hint-keys={hintKeys ? 'r,0' : undefined}
        onClick={zoom.reset}
        data-testid={`mermaid-reset-${variant}`}
      >
        <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
      </button>
      {variant === 'inline' && onExpand !== undefined ? (
        <button
          type="button"
          className={styles['mermaidControlButton']}
          data-tooltip={`${expandLabel} (e)`}
          aria-label={expandLabel}
          aria-keyshortcuts="e"
          data-hint-keys="e"
          onClick={onExpand}
          data-testid="mermaid-expand"
        >
          <Maximize2 size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}
