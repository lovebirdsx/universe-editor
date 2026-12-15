/*---------------------------------------------------------------------------------------------
 *  useMarkdownLinkHints — auxiliary-window linking.
 *
 *  The preview may live in an auxiliary editor window: its anchors are shape-
 *  compatible but not `instanceof HTMLAnchorElement`, and keyboard events travel
 *  through that window's document, not the main one. `happy-dom` shares DOM
 *  constructors across `new Window()`, so the shape test uses a pure double;
 *  the document-scope test uses a separate happy-dom Window to prove the
 *  listener follows the root's ownerDocument.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { Window } from 'happy-dom'
import { act, cleanup, renderHook } from '@testing-library/react'
import { collectHintTargets, useMarkdownLinkHints } from '../useMarkdownLinkHints.js'
import { DEFAULT_HINT_CHARS, generateHintLabels } from '../markdownLinkHints.js'

function rect(top: number, left: number, right: number, bottom: number): DOMRect {
  return {
    x: left,
    y: top,
    top,
    left,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({}),
  } as DOMRect
}

afterEach(() => cleanup())

function press(win: Window, doc: Document, key: string): void {
  act(() => {
    doc.dispatchEvent(
      new win.KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    )
  })
}

function pressOn(win: Window, target: EventTarget, key: string): void {
  act(() => {
    target.dispatchEvent(
      new win.KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    )
  })
}

describe('collectHintTargets', () => {
  it('collects a foreign-realm anchor by shape', () => {
    const anchor = {
      nodeType: 1,
      tagName: 'A',
      getAttribute: () => null,
      hasAttribute: () => false,
      getBoundingClientRect: () => rect(10, 10, 100, 20),
    } as unknown as HTMLElement
    const root = {
      getBoundingClientRect: () => rect(0, 0, 1000, 1000),
      querySelectorAll: () => [anchor, { nodeType: 3 }],
    } as unknown as HTMLElement

    expect(collectHintTargets(root)).toEqual([{ el: anchor, keys: undefined }])
  })

  it('uses explicit data-hint-keys and skips disabled targets', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)

    const button = doc.createElement('button')
    button.setAttribute('data-hint-keys', 'i, +, =')
    button.getBoundingClientRect = () => rect(10, 10, 100, 20)
    const disabled = doc.createElement('button')
    disabled.setAttribute('data-hint-keys', 'o')
    disabled.disabled = true
    disabled.getBoundingClientRect = () => rect(20, 10, 100, 20)
    root.append(button, disabled)

    expect(collectHintTargets(root)).toEqual([{ el: button, keys: ['i', '+', '='] }])
  })

  it('limits fixed action keys to the group that holds focus', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    doc.body.appendChild(root)

    const firstGroup = doc.createElement('div')
    firstGroup.setAttribute('data-hint-group', '')
    firstGroup.getBoundingClientRect = () => rect(0, 0, 1000, 100)
    const secondGroup = doc.createElement('div')
    secondGroup.setAttribute('data-hint-group', '')
    secondGroup.getBoundingClientRect = () => rect(200, 0, 1000, 300)

    const firstButton = doc.createElement('button')
    firstButton.setAttribute('data-hint-keys', 'i')
    firstButton.getBoundingClientRect = () => rect(10, 10, 100, 20)
    const secondButton = doc.createElement('button')
    secondButton.setAttribute('data-hint-keys', 'i')
    secondButton.getBoundingClientRect = () => rect(210, 10, 300, 20)
    firstGroup.appendChild(firstButton)
    secondGroup.appendChild(secondButton)
    root.append(firstGroup, secondGroup)
    secondButton.focus()

    expect(collectHintTargets(root)).toEqual([{ el: secondButton, keys: ['i'] }])
  })
})

describe('useMarkdownLinkHints — listener scope', () => {
  it('owns the keyboard on the root document of an auxiliary window', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    doc.body.appendChild(root)

    const clicks: string[] = []
    for (const [name, href] of [
      ['a', 'https://example.com/a'],
      ['b', 'https://example.com/b'],
    ] as const) {
      const anchor = doc.createElement('a')
      anchor.setAttribute('href', href)
      anchor.getBoundingClientRect = () => rect(10, 10, 100, 20)
      anchor.addEventListener('click', () => clicks.push(name))
      root.appendChild(anchor)
    }

    const rootRef = { current: root }
    const { result } = renderHook(() => useMarkdownLinkHints(rootRef), { container: doc.body })

    act(() => result.current.show('default'))
    expect(result.current.markers).toHaveLength(2)

    // The label for the first link is a single home-row character; pressing it
    // follows that link via the synthetic click.
    const label = generateHintLabels(2, DEFAULT_HINT_CHARS)[0]!
    expect(label).toHaveLength(1)

    // The main document is not the preview's document: its keys must not reach
    // this hook (otherwise a preview in another window would steal main keys).
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: label, bubbles: true, cancelable: true }),
      )
    })
    expect(clicks).toHaveLength(0)

    act(() => {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', {
          key: label,
          bubbles: true,
          cancelable: true,
        }) as unknown as Event,
      )
    })
    expect(clicks).toEqual(['a'])
  })

  it('preempts the document-capture keybinding dispatcher while hints are shown', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    doc.body.appendChild(root)

    // The workbench dispatcher is a document-capture listener registered long
    // before any hint mounts. A label like `a` must not also resolve the chat's
    // bare-`a` scroll-to-top binding.
    const dispatcherSaw: string[] = []
    doc.addEventListener('keydown', (e) => dispatcherSaw.push((e as KeyboardEvent).key), true)

    const clicks: string[] = []
    const anchor = doc.createElement('a')
    anchor.setAttribute('href', 'https://example.com/a')
    anchor.getBoundingClientRect = () => rect(10, 10, 100, 20)
    anchor.addEventListener('click', () => clicks.push('a'))
    root.appendChild(anchor)

    const rootRef = { current: root }
    const { result } = renderHook(() => useMarkdownLinkHints(rootRef), { container: doc.body })
    act(() => result.current.show('default'))

    const label = generateHintLabels(1, DEFAULT_HINT_CHARS)[0]!
    act(() => {
      // happy-dom only walks the Window on document-targeted events; Chromium
      // includes it for element targets too (that is what the Vim dispatcher
      // relies on), so dispatching on the document is the faithful stand-in.
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', {
          key: label,
          bubbles: true,
          cancelable: true,
        }) as unknown as Event,
      )
    })

    expect(clicks).toEqual(['a'])
    expect(dispatcherSaw).toEqual([])
  })
})

describe('useMarkdownLinkHints — extra target roots', () => {
  it('collects links from an extra root and clamps labels to its own viewport', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const scrollRoot = doc.createElement('div') as HTMLElement
    scrollRoot.getBoundingClientRect = () => rect(100, 0, 500, 600)
    const pinned = doc.createElement('div') as HTMLElement
    pinned.getBoundingClientRect = () => rect(0, 0, 500, 80)
    doc.body.append(scrollRoot, pinned)

    const clicks: string[] = []
    const mainAnchor = doc.createElement('a')
    mainAnchor.setAttribute('href', 'https://example.com/main')
    mainAnchor.getBoundingClientRect = () => rect(120, 10, 200, 140)
    mainAnchor.addEventListener('click', () => clicks.push('main'))
    scrollRoot.appendChild(mainAnchor)

    const pinnedAnchor = doc.createElement('a')
    pinnedAnchor.setAttribute('href', 'https://example.com/pinned')
    pinnedAnchor.getBoundingClientRect = () => rect(10, 20, 120, 30)
    pinnedAnchor.addEventListener('click', () => clicks.push('pinned'))
    pinned.appendChild(pinnedAnchor)

    const rootRef = { current: scrollRoot }
    const extraRef = { current: pinned }
    const { result } = renderHook(() => useMarkdownLinkHints(rootRef, undefined, [extraRef]), {
      container: doc.body,
    })

    act(() => result.current.show('default'))
    expect(result.current.markers).toHaveLength(2)

    const pinnedMarker = result.current.markers.find((m) => m.el === pinnedAnchor)!
    // The pinned bar sits above the scroll root: its label must stay on the
    // anchor, not get clamped down to the scroll container's top edge.
    expect(pinnedMarker.top).toBe(10)
    expect(pinnedMarker.left).toBe(20)

    press(win, doc, pinnedMarker.label)
    expect(clicks).toEqual(['pinned'])
  })

  it('dismisses hints when an extra root scrolls', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const scrollRoot = doc.createElement('div') as HTMLElement
    scrollRoot.getBoundingClientRect = () => rect(100, 0, 500, 600)
    const pinned = doc.createElement('div') as HTMLElement
    pinned.getBoundingClientRect = () => rect(0, 0, 500, 80)
    doc.body.append(scrollRoot, pinned)

    const pinnedAnchor = doc.createElement('a')
    pinnedAnchor.setAttribute('href', 'https://example.com/pinned')
    pinnedAnchor.getBoundingClientRect = () => rect(10, 20, 120, 30)
    pinned.appendChild(pinnedAnchor)

    const rootRef = { current: scrollRoot }
    const extraRef = { current: pinned }
    const { result } = renderHook(() => useMarkdownLinkHints(rootRef, undefined, [extraRef]), {
      container: doc.body,
    })

    act(() => result.current.show('default'))
    expect(result.current.active).toBe(true)

    act(() => {
      pinned.dispatchEvent(new win.Event('scroll') as unknown as Event)
    })
    expect(result.current.active).toBe(false)
  })
})

describe('useMarkdownLinkHints — action targets', () => {
  it('activates data-hint-keys targets by primary key or alias', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    doc.body.appendChild(root)

    const clicks: string[] = []
    const button = doc.createElement('button')
    button.setAttribute('data-hint-keys', 'i,+,=')
    button.getBoundingClientRect = () => rect(10, 10, 100, 20)
    button.addEventListener('click', () => clicks.push('zoom-in'))
    root.appendChild(button)

    const rootRef = { current: root }
    const { result } = renderHook(() => useMarkdownLinkHints(rootRef), { container: doc.body })

    act(() => result.current.show('default'))
    expect(result.current.markers).toHaveLength(1)
    expect(result.current.markers[0]?.label).toBe('i')
    expect(root.hasAttribute('data-hint-mode')).toBe(true)

    press(win, doc, 'i')
    expect(clicks).toEqual(['zoom-in'])
    expect(result.current.active).toBe(false)
    expect(root.hasAttribute('data-hint-mode')).toBe(false)

    // The standard zoom-in shortcut still works as an alias.
    act(() => result.current.show('default'))
    press(win, doc, '+')
    expect(clicks).toEqual(['zoom-in', 'zoom-in'])
  })
})

describe('useMarkdownLinkHints — open targets', () => {
  it('re-dispatches the trigger target as click modifiers', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    doc.body.appendChild(root)

    const clicks: MouseEvent[] = []
    const anchor = doc.createElement('a')
    anchor.setAttribute('href', 'https://example.com/a')
    anchor.getBoundingClientRect = () => rect(10, 10, 100, 20)
    anchor.addEventListener('click', (e) => clicks.push(e as MouseEvent))
    root.appendChild(anchor)

    const rootRef = { current: root }
    const { result } = renderHook(() => useMarkdownLinkHints(rootRef), { container: doc.body })

    act(() => result.current.show('side'))
    press(win, doc, 'a')
    expect(clicks).toHaveLength(1)
    expect(clicks[0]).toMatchObject({ ctrlKey: true, metaKey: true, altKey: false })

    act(() => result.current.show('newWindow'))
    press(win, doc, 'a')
    expect(clicks).toHaveLength(2)
    expect(clicks[1]).toMatchObject({ ctrlKey: false, metaKey: false, altKey: true })

    act(() => result.current.show('default'))
    press(win, doc, 'a')
    expect(clicks).toHaveLength(3)
    expect(clicks[2]).toMatchObject({ ctrlKey: false, metaKey: false, altKey: false })
  })
})

describe('useMarkdownLinkHints — renderer dialogs', () => {
  it('keeps owning the keyboard inside its own renderer dialog', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const rootRef: { current: HTMLDivElement | null } = { current: null }
    const { result } = renderHook(() => useMarkdownLinkHints(rootRef), { container: doc.body })

    // Mount the DOM after renderHook: React's root clears its container on the
    // first render, which would detach elements appended to doc.body earlier.
    const dialog = doc.createElement('div')
    dialog.setAttribute('data-renderer-dialog', '')
    const root = doc.createElement('div')
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    dialog.appendChild(root)
    doc.body.appendChild(dialog)

    const clicks: string[] = []
    const anchor = doc.createElement('a')
    anchor.setAttribute('href', 'https://example.com/a')
    anchor.getBoundingClientRect = () => rect(10, 10, 100, 20)
    anchor.addEventListener('click', () => clicks.push('a'))
    root.appendChild(anchor)
    rootRef.current = root

    act(() => result.current.show('default'))
    expect(result.current.markers).toHaveLength(1)

    pressOn(win, anchor, generateHintLabels(1, DEFAULT_HINT_CHARS)[0]!)
    expect(result.current.active).toBe(false)
    expect(clicks).toEqual(['a'])
  })

  it('yields to a different renderer dialog that opens on top', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const rootRef: { current: HTMLDivElement | null } = { current: null }
    const { result } = renderHook(() => useMarkdownLinkHints(rootRef), { container: doc.body })

    const root = doc.createElement('div')
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    doc.body.appendChild(root)

    const clicks: string[] = []
    const anchor = doc.createElement('a')
    anchor.setAttribute('href', 'https://example.com/a')
    anchor.getBoundingClientRect = () => rect(10, 10, 100, 20)
    anchor.addEventListener('click', () => clicks.push('a'))
    root.appendChild(anchor)
    rootRef.current = root

    act(() => result.current.show('default'))

    const dialog = doc.createElement('div')
    dialog.setAttribute('data-renderer-dialog', '')
    const foreign = doc.createElement('button')
    dialog.appendChild(foreign)
    doc.body.appendChild(dialog)

    pressOn(win, foreign, generateHintLabels(1, DEFAULT_HINT_CHARS)[0]!)
    expect(clicks).toEqual([])
    expect(result.current.active).toBe(false)
  })
})

describe('useMarkdownLinkHints — input guards', () => {
  it('ignores IME composition keystrokes', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    doc.body.appendChild(root)

    const clicks: string[] = []
    const anchor = doc.createElement('a')
    anchor.setAttribute('href', 'https://example.com/a')
    anchor.getBoundingClientRect = () => rect(10, 10, 100, 20)
    anchor.addEventListener('click', () => clicks.push('a'))
    root.appendChild(anchor)

    const rootRef = { current: root }
    const { result } = renderHook(() => useMarkdownLinkHints(rootRef), { container: doc.body })
    act(() => result.current.show('default'))
    expect(result.current.active).toBe(true)

    // A composed `a` belongs to the IME session, not to the hint filter.
    const event = new win.KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })
    Object.defineProperty(event, 'isComposing', { value: true })
    act(() => {
      doc.dispatchEvent(event as unknown as Event)
    })

    expect(result.current.active).toBe(true)
    expect(clicks).toHaveLength(0)
  })
})
