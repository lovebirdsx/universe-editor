/*---------------------------------------------------------------------------------------------
 *  Tests for CollapsibleSlot — the shared collapse shell: header toggles,
 *  aria-expanded reflects state, body renders only when expanded, summary shows
 *  when collapsed, and the kind label surfaces as a tooltip.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { CollapsibleSlot } from '../layout/CollapsibleSlot.js'

afterEach(() => {
  cleanup()
})

function renderSlot(collapsed: boolean, onToggle = vi.fn()) {
  render(
    <ul>
      <CollapsibleSlot
        icon={<span>icon</span>}
        kindLabel="read"
        title={<span>the title</span>}
        summary="a short summary"
        collapsed={collapsed}
        onToggle={onToggle}
      >
        <div data-testid="slot-body">body content</div>
      </CollapsibleSlot>
    </ul>,
  )
  return onToggle
}

describe('CollapsibleSlot', () => {
  it('renders the body and title when expanded', () => {
    renderSlot(false)
    expect(screen.getByTestId('slot-body')).toBeTruthy()
    const body = screen.getByTestId('acp-collapsible-body')
    expect(body.contains(screen.getByTestId('slot-body'))).toBe(true)
    expect(screen.getByText('the title')).toBeTruthy()
    expect(screen.getByTestId('acp-collapsible-toggle').getAttribute('aria-expanded')).toBe('true')
  })

  it('hides the body and shows the summary when collapsed', () => {
    renderSlot(true)
    expect(screen.queryByTestId('slot-body')).toBeNull()
    expect(screen.queryByTestId('acp-collapsible-body')).toBeNull()
    expect(screen.getByText('a short summary')).toBeTruthy()
    expect(screen.getByTestId('acp-collapsible-toggle').getAttribute('aria-expanded')).toBe('false')
  })

  it('exposes the kind label as the header tooltip', () => {
    renderSlot(true)
    expect(screen.getByTestId('acp-collapsible-toggle').getAttribute('data-tooltip')).toBe('read')
  })

  it('invokes onToggle when the header is clicked', () => {
    const onToggle = renderSlot(false)
    fireEvent.click(screen.getByTestId('acp-collapsible-toggle'))
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('merges headerClassName onto the header button', () => {
    render(
      <ul>
        <CollapsibleSlot
          icon={<span>icon</span>}
          kindLabel="user"
          collapsed={false}
          onToggle={vi.fn()}
          headerClassName="sticky-header"
        >
          <div>body</div>
        </CollapsibleSlot>
      </ul>,
    )
    expect(screen.getByTestId('acp-collapsible-toggle').className).toContain('sticky-header')
  })

  it('renders headerPrefix inside the header before the kind icon', () => {
    render(
      <ul>
        <CollapsibleSlot
          icon={<span data-testid="kind-icon">icon</span>}
          kindLabel="user"
          collapsed={false}
          onToggle={vi.fn()}
          headerPrefix={<span data-testid="header-prefix">scope</span>}
        >
          <div>body</div>
        </CollapsibleSlot>
      </ul>,
    )
    const header = screen.getByTestId('acp-collapsible-toggle')
    const prefix = screen.getByTestId('header-prefix')
    const icon = screen.getByTestId('kind-icon')
    expect(header.contains(prefix)).toBe(true)
    // The prefix is wrapped in its own flex span, so compare document order
    // rather than direct children.
    expect(prefix.compareDocumentPosition(icon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders headerSuffix inside the header after the kind icon', () => {
    render(
      <ul>
        <CollapsibleSlot
          icon={<span data-testid="kind-icon">icon</span>}
          kindLabel="user"
          collapsed={false}
          onToggle={vi.fn()}
          headerSuffix={<span data-testid="header-suffix">scope</span>}
        >
          <div>body</div>
        </CollapsibleSlot>
      </ul>,
    )
    const header = screen.getByTestId('acp-collapsible-toggle')
    const suffix = screen.getByTestId('header-suffix')
    const icon = screen.getByTestId('kind-icon')
    expect(header.contains(suffix)).toBe(true)
    // The suffix is wrapped in its own flex span, so compare document order
    // rather than direct children.
    expect(suffix.compareDocumentPosition(icon) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
  })

  it('renders an interactive header suffix beside the toggle button without nesting buttons', () => {
    const onToggle = vi.fn()
    render(
      <ul>
        <CollapsibleSlot
          icon={<span data-testid="kind-icon">icon</span>}
          kindLabel="user"
          collapsed={false}
          onToggle={onToggle}
          interactiveHeaderSuffix={
            <button type="button" data-testid="header-button">
              provider
            </button>
          }
        >
          <div>body</div>
        </CollapsibleSlot>
      </ul>,
    )
    const toggle = screen.getByTestId('acp-collapsible-toggle')
    const suffix = screen.getByTestId('header-button')
    const icon = screen.getByTestId('kind-icon')
    expect(toggle.contains(suffix)).toBe(false)
    expect(suffix.parentElement?.contains(toggle)).toBe(false)
    expect(icon.compareDocumentPosition(suffix) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(suffix.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(suffix)
    expect(onToggle).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('renders headerTrailing at the trailing edge immediately left of the chevron', () => {
    render(
      <ul>
        <CollapsibleSlot
          icon={<span data-testid="kind-icon">icon</span>}
          kindLabel="agent"
          title={<span data-testid="slot-title">answer</span>}
          collapsed={false}
          onToggle={vi.fn()}
          headerTrailing={<span data-testid="header-trailing">20 tok/s</span>}
        >
          <div>body</div>
        </CollapsibleSlot>
      </ul>,
    )
    const header = screen.getByTestId('acp-collapsible-toggle')
    const title = screen.getByTestId('slot-title')
    const trailing = screen.getByTestId('header-trailing')
    expect(header.contains(trailing)).toBe(true)
    expect(trailing.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    const trailingSlot = trailing.parentElement
    const chevronSlot = header.lastElementChild
    expect(trailingSlot?.nextElementSibling).toBe(chevronSlot)
  })

  describe('actions', () => {
    function renderWithActions(collapsed: boolean) {
      const onAction = vi.fn()
      render(
        <ul>
          <CollapsibleSlot
            icon={<span>icon</span>}
            kindLabel="edit"
            title={<span>the title</span>}
            summary="a short summary"
            collapsed={collapsed}
            onToggle={vi.fn()}
            actions={
              <button type="button" data-testid="slot-action" onClick={onAction}>
                preview
              </button>
            }
          >
            <div data-testid="slot-body">body content</div>
          </CollapsibleSlot>
        </ul>,
      )
      return onAction
    }

    it('renders the action outside the toggle button (no nested buttons)', () => {
      renderWithActions(true)
      const action = screen.getByTestId('slot-action')
      expect(screen.getByTestId('acp-collapsible-toggle').contains(action)).toBe(false)
    })

    it('renders actions in both collapsed and expanded states', () => {
      renderWithActions(true)
      expect(screen.getByTestId('slot-action')).toBeTruthy()
      cleanup()
      renderWithActions(false)
      expect(screen.getByTestId('slot-action')).toBeTruthy()
    })

    it('does not toggle the slot when the action is clicked', () => {
      const onToggle = vi.fn()
      render(
        <ul>
          <CollapsibleSlot
            icon={<span>icon</span>}
            kindLabel="edit"
            collapsed
            onToggle={onToggle}
            actions={<button type="button" data-testid="slot-action" />}
          >
            <div>body</div>
          </CollapsibleSlot>
        </ul>,
      )
      fireEvent.click(screen.getByTestId('slot-action'))
      expect(onToggle).not.toHaveBeenCalled()
    })

    it('leaves the header unwrapped when no actions are given, so a sticky header keeps working', () => {
      renderSlot(false)
      const header = screen.getByTestId('acp-collapsible-toggle')
      // The header is a direct child of the slot root — an extra wrapper box
      // would clip a caller-applied `position: sticky` out of stickiness.
      expect(header.parentElement?.tagName).toBe('LI')
    })
  })
  it('renders the footer after the body in both collapsed and expanded states', () => {
    const renderWithFooter = (collapsed: boolean) =>
      render(
        <ul>
          <CollapsibleSlot
            icon={<span>icon</span>}
            kindLabel="task"
            collapsed={collapsed}
            onToggle={vi.fn()}
            footer={<div data-testid="slot-footer" />}
          >
            <div data-testid="slot-body">body</div>
          </CollapsibleSlot>
        </ul>,
      )
    renderWithFooter(true)
    expect(screen.getByTestId('slot-footer')).toBeTruthy()
    expect(screen.queryByTestId('slot-body')).toBeNull()
    cleanup()
    renderWithFooter(false)
    const footer = screen.getByTestId('slot-footer')
    expect(footer.previousElementSibling?.contains(screen.getByTestId('slot-body'))).toBe(true)
  })
})
