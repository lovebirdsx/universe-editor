/*---------------------------------------------------------------------------------------------
 *  AcpErrorRow tests — the raw upstream envelope must stay behind a collapsed
 *  details region, and a manual Retry only appears once auto-recovery is spent.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { observableValue } from '@universe-editor/platform'
import { setClipboardHost } from '@universe-editor/workbench-ui'
import type { AcpErrorTextInfo } from '@universe-editor/acp-view-model'
import type { IAcpSession } from '../../../services/acp/session/acpSessionService.js'
import type { AcpRecoveryState } from '../../../services/acp/session/acpSessionRecovery.js'
import { AcpErrorRow } from '../AcpErrorRow.js'

const POLICY_ERROR: AcpErrorTextInfo = {
  kind: 'upstream_policy',
  source: 'upstream',
  text: '400 - upstream: {"error":{"code":400,"status":"FAILED_PRECONDITION"}}',
  httpStatus: 400,
  upstreamMessage: 'Request rejected in accordance with the terms of use and policies.',
  providerStatus: 'FAILED_PRECONDITION',
  jsonText: '{\n  "error": {\n    "code": 400\n  }\n}',
}

afterEach(() => {
  cleanup()
  setClipboardHost(undefined)
})

function makeSession(
  state: AcpRecoveryState | undefined,
  readOnly = false,
): { session: IAcpSession; retry: ReturnType<typeof vi.fn> } {
  const retry = vi.fn(() => Promise.resolve())
  const session = {
    recoveryState: observableValue<AcpRecoveryState | undefined>('recovery', state),
    readOnly,
    retryRecovery: retry,
  } as unknown as IAcpSession
  return { session, retry }
}

function renderRow(
  overrides: {
    info?: AcpErrorTextInfo
    collapsed?: boolean
    session?: IAcpSession
    onToggle?: () => void
    bookmark?: number
  } = {},
): ReturnType<typeof render> {
  return render(
    <AcpErrorRow
      info={overrides.info ?? POLICY_ERROR}
      messageId="msg-1"
      slotKey="m:msg-1"
      collapsed={overrides.collapsed ?? true}
      onToggle={overrides.onToggle ?? (() => {})}
      session={overrides.session ?? makeSession(undefined).session}
      isFocused={false}
      {...(overrides.bookmark !== undefined ? { bookmark: overrides.bookmark } : {})}
    />,
  )
}

describe('AcpErrorRow', () => {
  it('collapses the raw envelope into one compact header line', () => {
    renderRow()
    const row = screen.getByTestId('acp-error-row')
    expect(row.dataset['role']).toBe('error')
    expect(row.dataset['stickyKey']).toBe('m:msg-1')
    expect(row.dataset['stickyDepth']).toBe('0')
    expect(screen.getByTestId('acp-error-summary-toggle').textContent).toContain(
      'rejected this request on policy grounds',
    )
    expect(screen.getByTestId('acp-error-summary-toggle').textContent).toContain('HTTP 400')
    expect(screen.queryByTestId('acp-error-details')).toBeNull()
    expect(screen.queryByTestId('acp-error-raw')).toBeNull()
  })

  it('toggles through the header summary button', () => {
    const onToggle = vi.fn()
    renderRow({ onToggle })
    fireEvent.click(screen.getByTestId('acp-error-summary-toggle'))
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('shows the raw text and the formatted JSON when expanded', () => {
    renderRow({ collapsed: false })
    expect(screen.getByTestId('acp-error-details')).toBeTruthy()
    expect(screen.getByTestId('acp-error-raw').textContent).toBe(POLICY_ERROR.text)
    expect(screen.getByTestId('acp-error-json').textContent).toContain('"code": 400')
    expect(screen.getByTestId('acp-error-summary-toggle').getAttribute('aria-expanded')).toBe(
      'true',
    )
  })

  it('copies the raw text and flips to the copied state', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    setClipboardHost({ readClipboardText: vi.fn(), writeClipboardText: writeText })
    renderRow({ collapsed: false })
    const button = screen.getByTestId('acp-error-copy')
    fireEvent.click(button)
    await act(async () => {})
    expect(writeText).toHaveBeenCalledWith(POLICY_ERROR.text)
    expect(button.textContent).toContain('Copied')
  })

  it('offers a manual retry only once recovery is exhausted', () => {
    const retrying = makeSession({
      phase: 'retrying',
      attempt: 1,
      maxAttempts: 8,
      reason: 'upstream_policy',
      nextAttemptAt: Date.now() + 5000,
    })
    const { unmount } = renderRow({ session: retrying.session })
    expect(screen.queryByTestId('acp-error-retry')).toBeNull()
    unmount()

    const exhausted = makeSession({
      phase: 'exhausted',
      attempt: 8,
      maxAttempts: 8,
      reason: 'upstream_policy',
    })
    renderRow({ session: exhausted.session })
    fireEvent.click(screen.getByTestId('acp-error-retry'))
    expect(exhausted.retry).toHaveBeenCalledTimes(1)
  })

  it('hides the retry when the session is read-only', () => {
    const exhausted = makeSession(
      { phase: 'exhausted', attempt: 8, maxAttempts: 8, reason: 'upstream_policy' },
      true,
    )
    renderRow({ session: exhausted.session })
    expect(screen.queryByTestId('acp-error-retry')).toBeNull()
  })

  it('renders the bookmark badge inline in the header', () => {
    renderRow({ bookmark: 3 })
    expect(screen.getByTestId('acp-bookmark-badge').textContent).toBe('3')
  })
})
