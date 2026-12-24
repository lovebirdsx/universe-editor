import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LinkDetailsController,
  LINK_DETAILS_HIDE_GRACE_MS,
  LINK_DETAILS_HOVER_DELAY_MS,
  LINK_DETAILS_RESOLVE_NOTICE_MS,
} from '../LinkDetailsController.js'
import { registerLinkDetailsSurface } from '../linkDetailsRegistry.js'
import type { LinkDetails, LinkDetailsSurface } from '../types.js'

const BASE: LinkDetails = { kind: 'web', title: 'example.com', location: 'https://example.com' }

interface Fixture {
  readonly root: HTMLElement
  readonly first: HTMLAnchorElement
  readonly second: HTMLAnchorElement
  readonly controller: LinkDetailsController
  readonly disposeSurface: () => void
  readonly disposeController: () => void
}

function setup(
  overrides: Partial<LinkDetailsSurface> = {},
  firstDetails: LinkDetails = BASE,
): Fixture {
  document.body.innerHTML = `
    <div id="reader">
      <a id="first" href="https://example.com">first</a>
      <a id="second" href="https://example.org">second</a>
    </div>
    <div data-link-details-card></div>
  `
  const root = document.getElementById('reader')!
  const first = document.getElementById('first') as HTMLAnchorElement
  const second = document.getElementById('second') as HTMLAnchorElement
  const surface: LinkDetailsSurface = {
    root,
    describe: (anchor) => (anchor === first ? firstDetails : { kind: 'web', title: 'example.org' }),
    ...overrides,
  }
  const disposeSurface = registerLinkDetailsSurface(root, surface)
  const controller = new LinkDetailsController(document)
  controller.start()
  return {
    root,
    first,
    second,
    controller,
    disposeSurface,
    disposeController: () => controller.dispose(),
  }
}

function hover(element: Element): void {
  element.dispatchEvent(
    new MouseEvent('pointermove', { bubbles: true, clientX: 10, clientY: 10, buttons: 0 }),
  )
}

/** A mouseover produced by a layout change under a resting pointer. */
function mouseOver(element: Element): void {
  element.dispatchEvent(
    new MouseEvent('mouseover', { bubbles: true, clientX: 10, clientY: 10, buttons: 0 }),
  )
}

function leave(element: Element, related: EventTarget | null): void {
  element.dispatchEvent(
    new MouseEvent('mouseout', { bubbles: true, relatedTarget: related, buttons: 0 }),
  )
}

function focus(element: Element): void {
  element.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
}

function blur(element: Element, related: EventTarget | null = null): void {
  element.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: related }))
}

let fixture: Fixture | undefined

afterEach(() => {
  fixture?.disposeController()
  fixture?.disposeSurface()
  fixture = undefined
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('LinkDetailsController', () => {
  it('waits for a dwell before showing, then removes the card after leaving', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS - 1)
    expect(fixture.controller.getSnapshot()).toBeNull()
    vi.advanceTimersByTime(1)
    expect(fixture.controller.getSnapshot()?.details).toEqual(BASE)
    expect(fixture.first.getAttribute('aria-describedby')).toContain('link-details-')

    leave(fixture.first, document.body)
    vi.advanceTimersByTime(LINK_DETAILS_HIDE_GRACE_MS - 1)
    expect(fixture.controller.getSnapshot()).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(fixture.controller.getSnapshot()).toBeNull()
    expect(fixture.first.hasAttribute('aria-describedby')).toBe(false)
  })

  it('does not show when the pointer only passes over the link', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.first)
    vi.advanceTimersByTime(100)
    leave(fixture.first, document.body)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()).toBeNull()
  })

  it('keeps the card while the pointer moves into it', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    const card = document.querySelector('[data-link-details-card]')!
    leave(fixture.first, card)
    fixture.controller.onCardEnter()
    vi.advanceTimersByTime(1000)
    expect(fixture.controller.getSnapshot()).not.toBeNull()

    fixture.controller.onCardLeave()
    vi.advanceTimersByTime(LINK_DETAILS_HIDE_GRACE_MS)
    expect(fixture.controller.getSnapshot()).toBeNull()
  })

  it('shows immediately on keyboard focus and closes on blur', () => {
    vi.useFakeTimers()
    fixture = setup()
    focus(fixture.first)
    expect(fixture.controller.getSnapshot()).not.toBeNull()

    blur(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HIDE_GRACE_MS)
    expect(fixture.controller.getSnapshot()).toBeNull()
  })

  it('suppresses a link after Escape until the pointer leaves it', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(fixture.controller.getSnapshot()).toBeNull()

    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()).toBeNull()

    leave(fixture.first, document.body)
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()).not.toBeNull()
  })

  it('closes on mousedown without blocking focus-triggered reopening', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    fixture.first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(fixture.controller.getSnapshot()).toBeNull()
    focus(fixture.first)
    expect(fixture.controller.getSnapshot()).toBeNull()
  })

  it('closes when the reading area scrolls', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    document.dispatchEvent(new Event('scroll', { bubbles: false }))
    expect(fixture.controller.getSnapshot()).toBeNull()
  })

  it('ignores scrolls that cannot move the hovered link', () => {
    vi.useFakeTimers()
    fixture = setup()
    const unrelated = document.createElement('div')
    document.body.appendChild(unrelated)
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)

    unrelated.dispatchEvent(new Event('scroll'))
    expect(fixture.controller.getSnapshot()).not.toBeNull()

    fixture.root.dispatchEvent(new Event('scroll'))
    expect(fixture.controller.getSnapshot()).toBeNull()
  })

  it('keeps a pending hover when an unrelated element scrolls', () => {
    vi.useFakeTimers()
    fixture = setup()
    const unrelated = document.createElement('div')
    document.body.appendChild(unrelated)
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS - 100)

    unrelated.dispatchEvent(new Event('scroll'))
    vi.advanceTimersByTime(100)
    expect(fixture.controller.getSnapshot()).not.toBeNull()
  })

  it('keeps only one card and switches after the next link dwells', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()?.anchor).toBe(fixture.first)

    hover(fixture.second)
    expect(fixture.controller.getSnapshot()?.anchor).toBe(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()?.anchor).toBe(fixture.second)
  })

  it('keeps the card when the pointer crosses an adjacent link on its way into the card', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.second)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    const card = document.querySelector('[data-link-details-card]')!
    const shownId = fixture.controller.getSnapshot()?.id

    leave(fixture.second, fixture.first)
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS - 50)
    expect(fixture.controller.getSnapshot()?.id).toBe(shownId)

    leave(fixture.first, card)
    fixture.controller.onCardEnter()
    vi.advanceTimersByTime(1000)
    expect(fixture.controller.getSnapshot()?.id).toBe(shownId)
    expect(fixture.controller.getSnapshot()?.anchor).toBe(fixture.second)
  })

  it('adds resolved details after the slow-resolution notice', async () => {
    vi.useFakeTimers()
    let finish: ((details: LinkDetails) => void) | undefined
    fixture = setup({
      resolve: () =>
        new Promise<LinkDetails>((resolve) => {
          finish = resolve
        }),
    })
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()?.resolving).toBe(false)
    vi.advanceTimersByTime(LINK_DETAILS_RESOLVE_NOTICE_MS)
    expect(fixture.controller.getSnapshot()?.resolving).toBe(true)

    await Promise.resolve()
    finish?.({ kind: 'web', title: 'resolved', location: 'https://example.com/target' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const state = fixture.controller.getSnapshot()
    expect(state?.resolving).toBe(false)
    expect(state?.details.title).toBe('resolved')
  })

  it('keeps the same card when moving from the card back onto its link', async () => {
    vi.useFakeTimers()
    const resolve = vi.fn(async () => BASE)
    fixture = setup({ resolve })
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    await Promise.resolve()
    const card = document.querySelector('[data-link-details-card]')!
    const firstId = fixture.controller.getSnapshot()?.id
    leave(fixture.first, card)
    fixture.controller.onCardEnter()
    fixture.controller.onCardLeave()
    hover(fixture.first)
    expect(fixture.controller.getSnapshot()?.id).toBe(firstId)
    vi.advanceTimersByTime(1000)
    await Promise.resolve()
    expect(fixture.controller.getSnapshot()?.id).toBe(firstId)
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('allows the same link to show again after the window loses focus', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    window.dispatchEvent(new Event('blur'))
    expect(fixture.controller.getSnapshot()).toBeNull()

    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()).not.toBeNull()
  })

  it('cancels a pending hover when Escape is pressed and ignores editable targets', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(fixture.first)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()).toBeNull()

    leave(fixture.first, document.body)
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(fixture.controller.getSnapshot()).not.toBeNull()
  })

  it('suppresses hit testing while link hints own the reading surface', () => {
    vi.useFakeTimers()
    fixture = setup()
    fixture.root.setAttribute('data-hint-mode', '')
    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()).toBeNull()
  })

  it('ignores a link that appears under a stationary pointer until the pointer moves', () => {
    vi.useFakeTimers()
    fixture = setup()
    hover(document.body)
    // Replacing the content under a resting pointer makes the browser emit
    // mouseover without any pointer movement.
    mouseOver(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()).toBeNull()

    hover(fixture.first)
    vi.advanceTimersByTime(LINK_DETAILS_HOVER_DELAY_MS)
    expect(fixture.controller.getSnapshot()?.anchor).toBe(fixture.first)
  })
})
