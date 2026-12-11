import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ViewBody } from '../ViewBody.js'

describe('ViewBody focus zone', () => {
  it('keeps the view id / tabindex and renders a pulse overlay', () => {
    const { container } = render(<ViewBody viewId="test.view">content</ViewBody>)
    const root = container.firstElementChild as HTMLElement

    expect(root.getAttribute('data-view-id')).toBe('test.view')
    expect(root.getAttribute('data-focus-zone')).toBe('view')
    expect(root.tabIndex).toBe(-1)
    expect(root.textContent).toContain('content')

    const overlay = Array.from(root.children).find((child) =>
      child.hasAttribute('data-focus-pulse'),
    )
    expect(overlay?.getAttribute('aria-hidden')).toBe('true')
  })
})
