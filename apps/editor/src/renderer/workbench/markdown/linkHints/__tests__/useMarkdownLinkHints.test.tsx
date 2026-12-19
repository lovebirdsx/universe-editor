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

  it('collects mermaid subgraph toggles as generated-label targets', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    const toggle = doc.createElement('g')
    toggle.setAttribute('data-mermaid-subgraph-toggle', 'one')
    toggle.getBoundingClientRect = () => rect(10, 10, 100, 30)
    root.appendChild(toggle)

    expect(collectHintTargets(root)).toEqual([{ el: toggle, keys: undefined }])
  })

  it('keeps only the link hint when a subgraph toggle contains a link', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    const toggle = doc.createElement('g')
    toggle.setAttribute('data-mermaid-subgraph-toggle', 'one')
    toggle.getBoundingClientRect = () => rect(10, 10, 100, 30)
    const anchor = doc.createElement('a')
    anchor.setAttribute('href', 'https://example.com/inside')
    anchor.getBoundingClientRect = () => rect(20, 20, 80, 25)
    toggle.appendChild(anchor)
    root.appendChild(toggle)

    expect(collectHintTargets(root)).toEqual([{ el: anchor, keys: undefined }])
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

describe('useMarkdownLinkHints — re-anchor on content changes', () => {
  function setup(initialSignature = 0) {
    const win = new Window()
    const doc = win.document as unknown as Document
    const rootRef: { current: HTMLElement | null } = { current: null }
    const { result, rerender } = renderHook(
      ({ signature }: { signature: number }) => useMarkdownLinkHints(rootRef, signature),
      { initialProps: { signature: initialSignature }, container: doc.body },
    )
    const root = doc.createElement('div') as HTMLElement
    root.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
    doc.body.appendChild(root)
    rootRef.current = root
    const addAnchor = (name: string, bounds: () => DOMRect): HTMLAnchorElement => {
      const anchor = doc.createElement('a')
      anchor.setAttribute('href', `https://example.com/${name}`)
      anchor.getBoundingClientRect = bounds
      root.appendChild(anchor)
      return anchor
    }
    return { win, doc, root, rootRef, result, rerender, addAnchor }
  }

  it('repositions surviving markers and keeps their labels and keys', () => {
    const { result, rerender, addAnchor } = setup()
    let top = 10
    let left = 10
    const anchor = addAnchor('a', () => rect(top, left, 100, top + 20))
    act(() => result.current.show('default'))
    const before = result.current.markers[0]!
    const label = before.label
    const keys = before.keys
    expect(before.top).toBe(10)
    expect(before.left).toBe(10)

    top = 40
    left = 30
    rerender({ signature: 1 })
    const after = result.current.markers[0]!
    expect(after.el).toBe(anchor)
    expect(after.top).toBe(40)
    expect(after.left).toBe(30)
    expect(after.label).toBe(label)
    expect(after.keys).toBe(keys)
  })

  it('keeps the marker array reference when nothing moved', () => {
    const { result, rerender, addAnchor } = setup()
    addAnchor('a', () => rect(10, 10, 100, 20))
    act(() => result.current.show('default'))
    const markers = result.current.markers

    rerender({ signature: 1 })
    expect(result.current.markers).toBe(markers)
  })

  it('drops detached, collapsed, disabled and off-view targets', () => {
    const { result, rerender, addAnchor } = setup()
    const stay = addAnchor('stay', () => rect(10, 10, 100, 20))
    const detached = addAnchor('detached', () => rect(30, 10, 100, 40))
    let zeroWidth = false
    addAnchor('zero', () => (zeroWidth ? rect(50, 10, 10, 60) : rect(50, 10, 100, 60)))
    let offView = false
    addAnchor('off', () => (offView ? rect(2000, 10, 2100, 2020) : rect(70, 10, 100, 80)))
    const disabled = addAnchor('disabled', () => rect(90, 10, 100, 100))
    act(() => result.current.show('default'))
    expect(result.current.markers).toHaveLength(5)

    detached.remove()
    zeroWidth = true
    offView = true
    ;(disabled as unknown as { disabled: boolean }).disabled = true
    rerender({ signature: 1 })
    expect(result.current.active).toBe(true)
    expect(result.current.markers).toHaveLength(1)
    expect(result.current.markers[0]!.el).toBe(stay)

    stay.remove()
    rerender({ signature: 2 })
    expect(result.current.active).toBe(false)
  })

  it('clamps repositioned markers to the new viewport of their extra root', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const rootRef: { current: HTMLElement | null } = { current: null }
    const extraRef: { current: HTMLElement | null } = { current: null }
    const { result, rerender } = renderHook(
      ({ signature }: { signature: number }) =>
        useMarkdownLinkHints(rootRef, signature, [extraRef]),
      { initialProps: { signature: 0 }, container: doc.body },
    )
    const scrollRoot = doc.createElement('div') as HTMLElement
    scrollRoot.getBoundingClientRect = () => rect(100, 0, 500, 600)
    const pinned = doc.createElement('div') as HTMLElement
    let pinnedTop = 0
    pinned.getBoundingClientRect = () => rect(pinnedTop, 0, 500, pinnedTop + 80)
    doc.body.append(scrollRoot, pinned)
    rootRef.current = scrollRoot
    extraRef.current = pinned

    let anchorTop = 10
    const anchor = doc.createElement('a')
    anchor.setAttribute('href', 'https://example.com/pinned')
    anchor.getBoundingClientRect = () => rect(anchorTop, 20, 120, anchorTop + 10)
    pinned.appendChild(anchor)

    act(() => result.current.show('default'))
    expect(result.current.markers[0]!.top).toBe(10)

    pinnedTop = 400
    anchorTop = 395
    rerender({ signature: 1 })
    const marker = result.current.markers[0]!
    expect(marker.top).toBe(400)
    expect(marker.left).toBe(20)
  })

  it('preserves the typed prefix and the full marker set across re-anchor', () => {
    const { win, doc, result, rerender, addAnchor } = setup()
    const anchors: HTMLAnchorElement[] = []
    for (let i = 0; i < 10; i++) {
      anchors.push(addAnchor(`a${i}`, () => rect(10 + i * 20, 10, 100, 25 + i * 20)))
    }
    act(() => result.current.show('default'))
    const labels = result.current.markers.map((marker) => marker.label)
    expect(labels).toHaveLength(10)
    const counts = new Map<string, number>()
    for (const label of labels) {
      const first = label.charAt(0)
      counts.set(first, (counts.get(first) ?? 0) + 1)
    }
    const prefix = [...counts].find(([, count]) => count >= 2)![0]
    const matched = labels.map((label) => label.startsWith(prefix))
    const nonMatchIdx = matched.indexOf(false)
    expect(nonMatchIdx).toBeGreaterThanOrEqual(0)

    press(win, doc, prefix)
    expect(result.current.active).toBe(true)
    expect(result.current.typed).toBe(prefix)
    expect(result.current.markers).toHaveLength(counts.get(prefix)!)

    // Move an anchor hidden by the prefix filter: re-anchor must still update it
    // because it walks the full set, and Backspace must bring it back.
    ;(anchors[nonMatchIdx] as HTMLAnchorElement).getBoundingClientRect = () =>
      rect(300, 10, 400, 320)
    rerender({ signature: 1 })
    expect(result.current.typed).toBe(prefix)
    expect(result.current.markers).toHaveLength(counts.get(prefix)!)

    press(win, doc, 'Backspace')
    expect(result.current.typed).toBe('')
    // Re-anchor again to re-display the full set: a move after Backspace must
    // bring back the targets that were hidden by the prefix filter, including
    // the one that moved while it was filtered out.
    const moveIdx = nonMatchIdx === 0 ? 1 : 0
    anchors[moveIdx]!.getBoundingClientRect = () => rect(400, 10, 500, 420)
    rerender({ signature: 2 })
    expect(result.current.markers).toHaveLength(10)
    const moved = result.current.markers.find((m) => m.el === anchors[nonMatchIdx])
    expect(moved?.top).toBe(300)
  })

  it('hides when a content change leaves no marker matching the typed prefix', () => {
    const { win, doc, result, rerender, addAnchor } = setup()
    const anchors: HTMLAnchorElement[] = []
    for (let i = 0; i < 10; i++) {
      anchors.push(addAnchor(`a${i}`, () => rect(10 + i * 20, 10, 100, 25 + i * 20)))
    }
    act(() => result.current.show('default'))
    const labels = result.current.markers.map((marker) => marker.label)
    const counts = new Map<string, number>()
    for (const label of labels) {
      const first = label.charAt(0)
      counts.set(first, (counts.get(first) ?? 0) + 1)
    }
    const prefix = [...counts].find(([, count]) => count >= 2)![0]
    press(win, doc, prefix)
    const matchedIdx = labels
      .map((label, idx) => (label.startsWith(prefix) ? idx : -1))
      .filter((idx) => idx >= 0)

    for (const idx of matchedIdx) anchors[idx]!.remove()
    rerender({ signature: 1 })
    expect(result.current.active).toBe(false)
    expect(result.current.typed).toBe('')
  })

  it('does not open hints when the signature changes while inactive', () => {
    const { result, rerender, addAnchor } = setup()
    addAnchor('a', () => rect(10, 10, 100, 20))
    rerender({ signature: 1 })
    expect(result.current.active).toBe(false)
    expect(result.current.markers).toHaveLength(0)
  })

  it('still dismisses on scroll, wheel, resize and blur after re-anchor', () => {
    const { win, root, result, rerender, addAnchor } = setup()
    addAnchor('a', () => rect(10, 10, 100, 20))
    const events = [
      () => root.dispatchEvent(new win.Event('scroll') as unknown as Event),
      () => root.dispatchEvent(new win.Event('wheel') as unknown as Event),
      () => win.dispatchEvent(new win.Event('resize')),
      () => win.dispatchEvent(new win.Event('blur')),
    ]
    for (const [i, fire] of events.entries()) {
      act(() => result.current.show('default'))
      rerender({ signature: i + 1 })
      expect(result.current.active).toBe(true)
      act(() => {
        fire()
      })
      expect(result.current.active).toBe(false)
    }
  })
})
