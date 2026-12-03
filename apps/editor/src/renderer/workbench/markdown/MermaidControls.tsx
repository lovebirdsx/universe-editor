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
  return (
    <div className={styles['mermaidControls']} data-testid={`mermaid-controls-${variant}`}>
      {variant === 'overlay' && onClose !== undefined ? (
        <button
          type="button"
          className={styles['mermaidControlButton']}
          data-tooltip={localize('markdown.mermaid.close', 'Close')}
          aria-label={localize('markdown.mermaid.close', 'Close')}
          onClick={onClose}
          data-testid="mermaid-close"
        >
          <X size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      ) : null}
      <button
        type="button"
        className={styles['mermaidControlButton']}
        data-tooltip={localize('markdown.mermaid.zoomOut', 'Zoom out')}
        aria-label={localize('markdown.mermaid.zoomOut', 'Zoom out')}
        onClick={zoom.zoomOut}
        disabled={!zoom.canZoomOut}
        data-testid={`mermaid-zoom-out-${variant}`}
      >
        <ZoomOut size={14} strokeWidth={2} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles['mermaidControlButton']}
        data-tooltip={localize('markdown.mermaid.zoomIn', 'Zoom in')}
        aria-label={localize('markdown.mermaid.zoomIn', 'Zoom in')}
        onClick={zoom.zoomIn}
        disabled={!zoom.canZoomIn}
        data-testid={`mermaid-zoom-in-${variant}`}
      >
        <ZoomIn size={14} strokeWidth={2} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles['mermaidControlButton']}
        data-tooltip={resetLabel}
        aria-label={resetLabel}
        onClick={zoom.reset}
        data-testid={`mermaid-reset-${variant}`}
      >
        <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
      </button>
      {variant === 'inline' && onExpand !== undefined ? (
        <button
          type="button"
          className={styles['mermaidControlButton']}
          data-tooltip={localize('markdown.mermaid.expand', 'Expand')}
          aria-label={localize('markdown.mermaid.expand', 'Expand')}
          onClick={onExpand}
          data-testid="mermaid-expand"
        >
          <Maximize2 size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}
