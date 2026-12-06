import { useId, useRef, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { AcpErrorTextInfo, AcpErrorTextKind } from '@universe-editor/acp-view-model'
import { strings } from '../strings.js'
import { MessageActionsButton } from './MessageActionsButton.js'

/**
 * Compact failed-turn row for the phone timeline. Same contract as the desktop
 * row: one human sentence by default, raw provider text (and its JSON, when the
 * gateway sent one) behind a toggle. No inline retry — the mobile protocol
 * carries no recovery state.
 */
export function ErrorRow({
  info,
  onActionsClick,
}: {
  readonly info: AcpErrorTextInfo
  readonly onActionsClick?: (element: HTMLDivElement) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const rootRef = useRef<HTMLDivElement | null>(null)
  return (
    <div className="timeline-error" data-testid="timeline-error" data-role="error" ref={rootRef}>
      <div className="timeline-error__header">
        <AlertTriangle size={16} className="timeline-error__icon" aria-hidden="true" />
        <button
          type="button"
          className="timeline-error__toggle"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((value) => !value)}
          data-testid="timeline-error-toggle"
        >
          <span className="timeline-error__summary" title={summarize(info)}>
            {summarize(info)}
          </span>
          <span className="timeline-error__action">
            {expanded ? strings.errorDetailsHide : strings.errorDetails}
          </span>
        </button>
        {onActionsClick !== undefined && (
          <MessageActionsButton
            testId="agent-message-actions"
            onClick={() => {
              if (rootRef.current !== null) onActionsClick(rootRef.current)
            }}
          />
        )}
      </div>
      {expanded && (
        <div
          className="timeline-error__details"
          id={detailsId}
          data-testid="timeline-error-details"
        >
          <div className="timeline-error__label">{strings.errorRawText}</div>
          <pre className="timeline-error__raw">{info.text}</pre>
          {info.jsonText !== undefined && (
            <details className="timeline-error__json" data-testid="timeline-error-json">
              <summary>{strings.errorRawJson}</summary>
              <pre className="timeline-error__raw">{info.jsonText}</pre>
            </details>
          )}
        </div>
      )}
    </div>
  )
}

function summarize(info: AcpErrorTextInfo): string {
  const base = summaryFor(info.kind)
  return info.httpStatus !== undefined ? `${base}（HTTP ${info.httpStatus}）` : base
}

function summaryFor(kind: AcpErrorTextKind): string {
  switch (kind) {
    case 'upstream_policy':
      return strings.errorSummaryUpstreamPolicy
    case 'rate_limited':
      return strings.errorSummaryRateLimited
    case 'quota':
      return strings.errorSummaryQuota
    case 'auth':
      return strings.errorSummaryAuth
    case 'transient':
      return strings.errorSummaryTransient
    case 'invalid_request':
      return strings.errorSummaryInvalidRequest
    case 'unknown':
      return strings.errorSummaryUnknown
  }
}
