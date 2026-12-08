/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Structural toolbar shared by zoomable previews. It only renders DOM, ARIA and
 *  test hooks — icons, labels and CSS classes are injected by the caller so this
 *  package stays free of icon libraries and application styling.
 *--------------------------------------------------------------------------------------------*/

import type { ReactNode } from 'react'
import type { UseZoomPanResult } from './useZoomPan.js'

export interface ZoomControlButton {
  readonly key: string
  readonly icon: ReactNode
  readonly label: string
  readonly onClick: () => void
  readonly testId: string
  readonly disabled?: boolean | undefined
  readonly tooltip?: string | undefined
  readonly ariaKeyshortcuts?: string | undefined
  readonly hintKeys?: string | undefined
}

export interface ZoomControlsProps {
  readonly buttons: readonly ZoomControlButton[]
  readonly testId?: string | undefined
  readonly className?: string | undefined
  readonly buttonClassName?: string | undefined
}

export function ZoomControls({ buttons, testId, className, buttonClassName }: ZoomControlsProps) {
  return (
    <div className={className} {...(testId === undefined ? {} : { 'data-testid': testId })}>
      {buttons.map((button) => (
        <button
          key={button.key}
          type="button"
          className={buttonClassName}
          data-tooltip={button.tooltip ?? button.label}
          aria-label={button.label}
          {...(button.ariaKeyshortcuts === undefined
            ? {}
            : { 'aria-keyshortcuts': button.ariaKeyshortcuts })}
          {...(button.hintKeys === undefined ? {} : { 'data-hint-keys': button.hintKeys })}
          onClick={button.onClick}
          disabled={button.disabled === true}
          data-testid={button.testId}
        >
          {button.icon}
        </button>
      ))}
    </div>
  )
}

export interface CreateZoomControlButtonsOptions {
  readonly zoom: Pick<UseZoomPanResult, 'zoomIn' | 'zoomOut' | 'reset' | 'canZoomIn' | 'canZoomOut'>
  readonly labels: {
    readonly zoomOut: string
    readonly zoomIn: string
    readonly reset: string
  }
  readonly icons: {
    readonly zoomOut: ReactNode
    readonly zoomIn: ReactNode
    readonly reset: ReactNode
  }
  readonly testIdFor: (kind: 'zoomOut' | 'zoomIn' | 'reset') => string
  /**
   * Inline Mermaid diagrams advertise the same keys the `f` hint mode overlays
   * on their controls; the expanded overlay and image preview leave it off.
   */
  readonly hintKeys?: boolean | undefined
  readonly actualSize?:
    | {
        readonly label: string
        readonly icon: ReactNode
        readonly onClick: () => void
        readonly testId: string
        readonly disabled?: boolean | undefined
      }
    | undefined
}

export function createZoomControlButtons({
  zoom,
  labels,
  icons,
  testIdFor,
  hintKeys = false,
  actualSize,
}: CreateZoomControlButtonsOptions): ZoomControlButton[] {
  const buttons: ZoomControlButton[] = [
    {
      key: 'zoom-out',
      icon: icons.zoomOut,
      label: labels.zoomOut,
      tooltip: `${labels.zoomOut} (o)`,
      ariaKeyshortcuts: 'o -',
      hintKeys: hintKeys ? 'o,-' : undefined,
      onClick: zoom.zoomOut,
      disabled: !zoom.canZoomOut,
      testId: testIdFor('zoomOut'),
    },
    {
      key: 'zoom-in',
      icon: icons.zoomIn,
      label: labels.zoomIn,
      tooltip: `${labels.zoomIn} (i)`,
      ariaKeyshortcuts: 'i + =',
      hintKeys: hintKeys ? 'i,+,=' : undefined,
      onClick: zoom.zoomIn,
      disabled: !zoom.canZoomIn,
      testId: testIdFor('zoomIn'),
    },
    {
      key: 'reset',
      icon: icons.reset,
      label: labels.reset,
      tooltip: `${labels.reset} (r)`,
      ariaKeyshortcuts: 'r 0',
      hintKeys: hintKeys ? 'r,0' : undefined,
      onClick: zoom.reset,
      testId: testIdFor('reset'),
    },
  ]
  if (actualSize !== undefined) {
    buttons.push({
      key: 'actual-size',
      icon: actualSize.icon,
      label: actualSize.label,
      tooltip: `${actualSize.label} (1)`,
      ariaKeyshortcuts: '1',
      hintKeys: hintKeys ? '1' : undefined,
      onClick: actualSize.onClick,
      disabled: actualSize.disabled === true,
      testId: actualSize.testId,
    })
  }
  return buttons
}
