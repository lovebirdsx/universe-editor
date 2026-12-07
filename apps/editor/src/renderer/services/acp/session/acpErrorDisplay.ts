/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  One human line for a recognised ACP error, shared by the compact error row and
 *  the sticky-scroll header so the two can never describe the same failure
 *  differently. Raw text stays behind the row's details toggle.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '@universe-editor/platform'
import type { AcpErrorTextInfo, AcpErrorTextKind } from '@universe-editor/acp-view-model'

export function describeAcpError(info: AcpErrorTextInfo): string {
  const summary = summaryFor(info.kind)
  return info.httpStatus !== undefined ? `${summary} · HTTP ${info.httpStatus}` : summary
}

function summaryFor(kind: AcpErrorTextKind): string {
  switch (kind) {
    case 'upstream_policy':
      return localize(
        'acp.error.summary.upstreamPolicy',
        'The upstream gateway rejected this request on policy grounds',
      )
    case 'rate_limited':
      return localize(
        'acp.error.summary.rateLimited',
        'The model provider is rate-limiting requests',
      )
    case 'quota':
      return localize('acp.error.summary.quota', 'Usage limit or quota exhausted')
    case 'auth':
      return localize('acp.error.summary.auth', 'Agent credentials are invalid or expired')
    case 'transient':
      return localize(
        'acp.error.summary.transient',
        'The upstream service is temporarily unavailable',
      )
    case 'invalid_request':
      return localize(
        'acp.error.summary.invalidRequest',
        'The upstream provider rejected this request',
      )
    case 'unknown':
      return localize('acp.error.summary.unknown', 'The agent reported an error')
  }
}
