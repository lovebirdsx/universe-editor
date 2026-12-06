import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { strings } from '../../strings.js'
import { AutoRetryRow } from '../AutoRetryRow.js'

describe('AutoRetryRow', () => {
  it('renders one status line with the sent text only in the tooltip', () => {
    render(<AutoRetryRow text="继续" />)
    const row = screen.getByTestId('timeline-auto-retry')
    expect(row.getAttribute('data-role')).toBe('auto-retry')
    expect(row.getAttribute('title')).toBe('继续')
    expect(row.textContent).toContain(strings.autoRetry)
    expect(row.textContent).not.toContain('继续')
  })
})
