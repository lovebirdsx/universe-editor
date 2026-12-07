/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpAutoRetryRow tests — the recovery continuation must read as one status
 *  line, with the text actually sent kept out of the visible content.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { AcpAutoRetryRow } from '../AcpAutoRetryRow.js'
import styles from '../agents.module.css'

afterEach(() => cleanup())

describe('AcpAutoRetryRow', () => {
  it('renders one compact status line with the sent text only in the tooltip', () => {
    render(<AcpAutoRetryRow text="继续" slotKey="m:retry" isFocused={false} />)
    const row = screen.getByTestId('acp-auto-retry-row')
    expect(row.tagName).toBe('LI')
    expect(row.dataset['role']).toBe('auto-retry')
    expect(row.dataset['timelineKey']).toBe('m:retry')
    expect(row.dataset['stickyKey']).toBe('m:retry')
    expect(row.dataset['stickyDepth']).toBe('0')
    expect(row.getAttribute('title')).toBe('继续')
    expect(row.textContent).toContain('Auto-retry')
    expect(row.textContent).not.toContain('继续')
  })

  it('renders the bookmark badge', () => {
    render(<AcpAutoRetryRow text="继续" slotKey="m:retry" isFocused={false} bookmark={3} />)
    const badge = screen.getByTestId('acp-bookmark-badge')
    expect(badge.textContent).toBe('3')
    expect(badge.getAttribute('data-bookmark-slot')).toBe('3')
  })

  it('marks the focused row', () => {
    render(<AcpAutoRetryRow text="继续" slotKey="m:retry" isFocused />)
    expect(screen.getByTestId('acp-auto-retry-row').className).toContain(
      styles['timelineSlotFocused'],
    )
  })
})
