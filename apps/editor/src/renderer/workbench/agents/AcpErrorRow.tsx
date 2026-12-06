/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpErrorRow — the compact row a failed agent turn collapses to. An error used
 *  to arrive as an ordinary message card (the upstream gateway streams its error
 *  envelope as an `agent_message_chunk`), so a wall of raw JSON ate the whole
 *  viewport. Here the header carries one human sentence; the raw text and the
 *  formatted JSON live behind a details toggle that starts collapsed in every
 *  fold mode. A manual Retry appears once auto-recovery gives up.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useState } from 'react'
import { AlertTriangle, Check, Copy, RotateCw } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import { writeClipboardText } from '@universe-editor/workbench-ui'
import type { AcpErrorTextInfo } from '@universe-editor/acp-view-model'
import { useObservable } from '../useService.js'
import type { IAcpSession } from '../../services/acp/session/acpSessionService.js'
import { describeAcpError } from '../../services/acp/session/acpErrorDisplay.js'
import styles from './agents.module.css'

export interface AcpErrorRowProps {
  readonly info: AcpErrorTextInfo
  /** Message id — the details region needs a stable, unique DOM id. */
  readonly messageId: string
  readonly slotKey: string
  readonly collapsed: boolean
  readonly onToggle: () => void
  readonly session: IAcpSession
  readonly isFocused: boolean
  readonly bookmark?: number
}

export function AcpErrorRow({
  info,
  messageId,
  slotKey,
  collapsed,
  onToggle,
  session,
  isFocused,
  bookmark,
}: AcpErrorRowProps) {
  const recovery = useObservable(session.recoveryState)
  const [copied, setCopied] = useState(false)
  const detailsId = `acp-error-details-${messageId}`
  const summary = describeAcpError(info)
  const showRetry = recovery?.phase === 'exhausted' && !session.readOnly

  useEffect(() => {
    if (!copied) return
    const id = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(id)
  }, [copied])

  const copy = (): void => {
    void writeClipboardText(info.text).then(
      () => setCopied(true),
      () => setCopied(false),
    )
  }

  return (
    <li
      className={styles['acpErrorRow'] + (isFocused ? ` ${styles['timelineSlotFocused']}` : '')}
      data-role="error"
      data-testid="acp-error-row"
      data-timeline-key={slotKey}
      data-sticky-key={slotKey}
      data-sticky-depth="0"
    >
      <div className={styles['acpErrorHeader']} data-sticky-header="">
        {bookmark !== undefined && (
          <span
            className={styles['acpErrorBookmark']}
            data-testid="acp-bookmark-badge"
            data-bookmark-slot={bookmark}
          >
            {bookmark}
          </span>
        )}
        <AlertTriangle size={14} className={styles['acpErrorIcon']} aria-hidden="true" />
        <button
          type="button"
          className={styles['acpErrorSummaryButton']}
          aria-expanded={!collapsed}
          aria-controls={detailsId}
          onClick={onToggle}
          data-testid="acp-error-summary-toggle"
        >
          <span className={styles['acpErrorSummary']} title={summary}>
            {summary}
          </span>
          <span className={styles['acpErrorToggleLabel']}>
            {collapsed
              ? localize('acp.error.details', 'Details')
              : localize('acp.error.detailsHide', 'Hide')}
          </span>
        </button>
        {showRetry && (
          <button
            type="button"
            className={styles['acpErrorRetry']}
            onClick={() => void session.retryRecovery()}
            data-testid="acp-error-retry"
          >
            <RotateCw size={12} aria-hidden="true" />
            {localize('acp.recovery.retry', 'Retry')}
          </button>
        )}
      </div>
      {!collapsed && (
        <div className={styles['acpErrorDetails']} id={detailsId} data-testid="acp-error-details">
          <div className={styles['acpErrorDetailsBar']}>
            <span>{localize('acp.error.rawText', 'Raw error')}</span>
            <button
              type="button"
              className={styles['acpErrorCopy']}
              onClick={copy}
              data-testid="acp-error-copy"
            >
              {copied ? (
                <Check size={12} aria-hidden="true" />
              ) : (
                <Copy size={12} aria-hidden="true" />
              )}
              {copied ? localize('acp.error.copied', 'Copied') : localize('acp.error.copy', 'Copy')}
            </button>
          </div>
          <pre className={styles['acpErrorRaw']} data-testid="acp-error-raw">
            {info.text}
          </pre>
          {info.jsonText !== undefined && (
            <details className={styles['acpErrorJson']} data-testid="acp-error-json">
              <summary>{localize('acp.error.rawJson', 'Raw JSON')}</summary>
              <pre className={styles['acpErrorRaw']}>{info.jsonText}</pre>
            </details>
          )}
        </div>
      )}
    </li>
  )
}
