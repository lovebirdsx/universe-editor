/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Toolbar shared by the inline Mermaid viewport and the expanded overlay. The
 *  zoom buttons come from the shared ZoomControls builder; icons, labels, CSS
 *  classes and test ids stay app-specific.
 *--------------------------------------------------------------------------------------------*/

import { Maximize2, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import {
  createZoomControlButtons,
  ZoomControls,
  type UseZoomPanResult,
  type ZoomControlButton,
} from '@universe-editor/workbench-ui'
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

  const buttons: ZoomControlButton[] = []
  if (variant === 'overlay' && onClose !== undefined) {
    buttons.push({
      key: 'close',
      icon: <X size={14} strokeWidth={2} aria-hidden="true" />,
      label: closeLabel,
      tooltip: `${closeLabel} (q)`,
      ariaKeyshortcuts: 'q Escape',
      onClick: onClose,
      testId: 'mermaid-close',
    })
  }
  buttons.push(
    ...createZoomControlButtons({
      zoom,
      labels: { zoomOut: zoomOutLabel, zoomIn: zoomInLabel, reset: resetLabel },
      icons: {
        zoomOut: <ZoomOut size={14} strokeWidth={2} aria-hidden="true" />,
        zoomIn: <ZoomIn size={14} strokeWidth={2} aria-hidden="true" />,
        reset: <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />,
      },
      testIdFor: (kind) =>
        kind === 'zoomOut'
          ? `mermaid-zoom-out-${variant}`
          : kind === 'zoomIn'
            ? `mermaid-zoom-in-${variant}`
            : `mermaid-reset-${variant}`,
      hintKeys,
    }),
  )
  if (variant === 'inline' && onExpand !== undefined) {
    buttons.push({
      key: 'expand',
      icon: <Maximize2 size={14} strokeWidth={2} aria-hidden="true" />,
      label: expandLabel,
      tooltip: `${expandLabel} (e)`,
      ariaKeyshortcuts: 'e',
      hintKeys: 'e',
      onClick: onExpand,
      testId: 'mermaid-expand',
    })
  }

  return (
    <ZoomControls
      buttons={buttons}
      className={styles['mermaidControls']}
      buttonClassName={styles['mermaidControlButton']}
      testId={`mermaid-controls-${variant}`}
    />
  )
}
