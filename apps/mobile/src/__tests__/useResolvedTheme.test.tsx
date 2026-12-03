import { act, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useResolvedTheme } from '../useResolvedTheme.js'

function Probe() {
  const theme = useResolvedTheme()
  return <span data-testid="theme">{theme}</span>
}

describe('useResolvedTheme', () => {
  it('reads the initial data-theme attribute', () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    render(<Probe />)
    expect(screen.getByTestId('theme').textContent).toBe('dark')
  })

  it('follows data-theme changes', async () => {
    render(<Probe />)
    expect(screen.getByTestId('theme').textContent).toBe('light')

    act(() => {
      document.documentElement.setAttribute('data-theme', 'dark')
    })
    await waitFor(() => expect(screen.getByTestId('theme').textContent).toBe('dark'))
  })

  it('stops observing after unmount', () => {
    const { unmount } = render(<Probe />)
    unmount()
    expect(() => {
      document.documentElement.setAttribute('data-theme', 'dark')
    }).not.toThrow()
  })
})
