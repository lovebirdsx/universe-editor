/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpAutoRetryRow — the one-line marker for a continuation the recovery
 *  machinery sent on its own. The turn was never user-authored, so it reads as
 *  a system status card instead of a user bubble; the text actually sent stays
 *  in the tooltip.
 *--------------------------------------------------------------------------------------------*/

import { RotateCcw } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import styles from './agents.module.css'

export function AcpAutoRetryRow({
  text,
  slotKey,
  isFocused,
  bookmark,
}: {
  readonly text: string
  readonly slotKey: string
  readonly isFocused: boolean
  readonly bookmark?: number
}) {
  return (
    <li
      className={styles['compactionCard'] + (isFocused ? ` ${styles['timelineSlotFocused']}` : '')}
      data-role="auto-retry"
      data-testid="acp-auto-retry-row"
      data-timeline-key={slotKey}
      data-sticky-key={slotKey}
      data-sticky-depth="0"
      title={text}
    >
      {bookmark !== undefined && (
        <span
          className={styles['acpErrorBookmark']}
          data-testid="acp-bookmark-badge"
          data-bookmark-slot={bookmark}
        >
          {bookmark}
        </span>
      )}
      <span className={styles['compactionIcon']} aria-hidden="true">
        <RotateCcw size={14} strokeWidth={1.75} />
      </span>
      <span className={styles['compactionText']}>
        {localize('acp.userMessage.autoRetry', 'Auto-retry')}
      </span>
    </li>
  )
}
