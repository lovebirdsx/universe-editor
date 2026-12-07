import type { AcpErrorTextInfo } from '@universe-editor/acp-view-model'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { strings } from '../../strings.js'
import { ErrorRow } from '../ErrorRow.js'

const POLICY_ERROR: AcpErrorTextInfo = {
  kind: 'upstream_policy',
  source: 'upstream',
  text: '400 - upstream: {"error":{"code":400,"status":"FAILED_PRECONDITION"}}',
  httpStatus: 400,
  upstreamMessage: 'Request rejected in accordance with the terms of use and policies.',
  providerStatus: 'FAILED_PRECONDITION',
  jsonText: '{\n  "error": {\n    "code": 400\n  }\n}',
}

describe('ErrorRow', () => {
  it('shows one human line and keeps the raw envelope hidden', () => {
    render(<ErrorRow info={POLICY_ERROR} />)
    const toggle = screen.getByTestId('timeline-error-toggle')
    expect(toggle.textContent).toContain(strings.errorSummaryUpstreamPolicy)
    expect(toggle.textContent).toContain('HTTP 400')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByTestId('timeline-error-details')).toBeNull()
  })

  it('expands to the raw text and the formatted JSON', () => {
    render(<ErrorRow info={POLICY_ERROR} />)
    fireEvent.click(screen.getByTestId('timeline-error-toggle'))
    const toggle = screen.getByTestId('timeline-error-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toContain(strings.errorDetailsHide)
    expect(screen.getByTestId('timeline-error-details').textContent).toContain(POLICY_ERROR.text)
    expect(screen.getByTestId('timeline-error-json').textContent).toContain('"code": 400')
  })

  it('omits the JSON block when the envelope carried no parseable one', () => {
    const plain: AcpErrorTextInfo = {
      kind: 'transient',
      source: 'upstream',
      text: '503 upstream: Bad Gateway',
      httpStatus: 503,
    }
    render(<ErrorRow info={plain} />)
    fireEvent.click(screen.getByTestId('timeline-error-toggle'))
    expect(screen.queryByTestId('timeline-error-json')).toBeNull()
  })

  it('passes its root element to the actions sheet callback', () => {
    const onActionsClick = vi.fn()
    render(<ErrorRow info={POLICY_ERROR} onActionsClick={onActionsClick} />)
    fireEvent.click(screen.getByTestId('agent-message-actions'))
    expect(onActionsClick).toHaveBeenCalledTimes(1)
    const element = onActionsClick.mock.calls[0]![0] as HTMLElement
    expect(element).toBe(screen.getByTestId('timeline-error'))
  })
})
