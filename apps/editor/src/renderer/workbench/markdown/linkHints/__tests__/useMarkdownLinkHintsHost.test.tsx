/*---------------------------------------------------------------------------------------------
 *  useMarkdownLinkHintsHost — focus registration and the context keys the
 *  global `f` / `F` link-hint commands gate on. A host that is not focused must
 *  not publish availability; focusing it must make `MarkdownPreviewRegistry`
 *  resolve to its controller, and content changes must dismiss live hints.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import {
  ContextKeyService,
  IContextKeyService,
  InstantiationService,
  ServiceCollection,
  URI,
} from '@universe-editor/platform'
import { ServicesContext } from '../../../useService.js'
import { MarkdownPreviewRegistry } from '../../../../services/editor/MarkdownPreviewRegistry.js'
import {
  registerWorkbenchDocument,
  setActiveWorkbenchDocument,
} from '../../../../services/windows/workbenchDocuments.js'
import {
  useMarkdownLinkHintsHost,
  type MarkdownLinkHintsHostState,
} from '../useMarkdownLinkHintsHost.js'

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

afterEach(() => {
  cleanup()
  MarkdownPreviewRegistry._resetForTests()
})

function setup(initialSignature = 0, withExtra = false) {
  const contextKeys = new ContextKeyService()
  const services = new ServiceCollection()
  services.set(IContextKeyService, contextKeys)
  const instantiation = new InstantiationService(services)
  let latest: MarkdownLinkHintsHostState | undefined

  function Host({ signature }: { readonly signature: number }) {
    const rootRef = useRef<HTMLDivElement | null>(null)
    const extraRootRef = useRef<HTMLDivElement | null>(null)
    const state = useMarkdownLinkHintsHost({
      rootRef,
      ...(withExtra ? { extraRootRefs: [extraRootRef] } : {}),
      registryUri: URI.parse('universe:/chat/session-1'),
      contentSignature: signature,
    })
    latest = state
    const setRef = (el: HTMLDivElement | null): void => {
      rootRef.current = el
      if (!el) return
      el.getBoundingClientRect = () => rect(0, 0, 1000, 1000)
      for (const anchor of el.querySelectorAll('a')) {
        anchor.getBoundingClientRect = () => rect(10, 10, 100, 20)
      }
    }
    const setExtraRef = (el: HTMLDivElement | null): void => {
      extraRootRef.current = el
      if (!el) return
      el.getBoundingClientRect = () => rect(0, 0, 1000, 100)
      for (const anchor of el.querySelectorAll('a')) {
        anchor.getBoundingClientRect = () => rect(5, 10, 100, 20)
      }
    }
    return (
      <div>
        <div ref={setRef} tabIndex={0} data-testid="root">
          <a href="https://example.com/a">a</a>
          <a href="https://example.com/b">b</a>
        </div>
        {withExtra && (
          <div ref={setExtraRef} tabIndex={0} data-testid="extra">
            <a href="https://example.com/c">c</a>
          </div>
        )}
      </div>
    )
  }

  const view = render(
    <ServicesContext.Provider value={instantiation}>
      <Host signature={initialSignature} />
    </ServicesContext.Provider>,
  )
  return {
    contextKeys,
    root: view.getByTestId('root') as HTMLDivElement,
    extraRoot: view.queryByTestId('extra') as HTMLDivElement | null,
    state: () => latest!,
    rerender: (signature: number) =>
      view.rerender(
        <ServicesContext.Provider value={instantiation}>
          <Host signature={signature} />
        </ServicesContext.Provider>,
      ),
  }
}

function focusIn(el: HTMLElement): void {
  act(() => {
    // The host now derives focus from activeElement, not from the event alone.
    el.focus()
    el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
  })
}

function focusOut(el: HTMLElement): void {
  act(() => {
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }))
  })
}

describe('useMarkdownLinkHintsHost', () => {
  it('publishes availability and registers the active controller on focus', () => {
    const { contextKeys, root } = setup()
    expect(contextKeys.get('markdownLinkHintsAvailable')).toBe(false)
    expect(MarkdownPreviewRegistry.getActive()).toBeUndefined()

    focusIn(root)
    expect(contextKeys.get('markdownLinkHintsAvailable')).toBe(true)
    expect(MarkdownPreviewRegistry.getActive()).toBeDefined()

    focusOut(root)
    expect(contextKeys.get('markdownLinkHintsAvailable')).toBe(false)
    expect(MarkdownPreviewRegistry.getActive()).toBeUndefined()
  })

  it('mirrors hint visibility into markdownPreviewLinkHintsVisible', () => {
    const { contextKeys, root, state } = setup()
    focusIn(root)
    const controller = MarkdownPreviewRegistry.getActive()!

    act(() => controller.showLinkHints('default'))
    expect(state().linkHints.active).toBe(true)
    expect(contextKeys.get('markdownPreviewLinkHintsVisible')).toBe(true)

    act(() => controller.hideLinkHints())
    expect(state().linkHints.active).toBe(false)
    expect(contextKeys.get('markdownPreviewLinkHintsVisible')).toBe(false)
  })

  it('keeps live hints when the content signature changes', () => {
    const { contextKeys, root, state, rerender } = setup(0)
    focusIn(root)
    act(() => MarkdownPreviewRegistry.getActive()!.showLinkHints('default'))
    expect(state().linkHints.active).toBe(true)
    const markers = state().linkHints.markers

    rerender(1)
    expect(state().linkHints.active).toBe(true)
    expect(state().linkHints.markers).toEqual(markers)
    expect(contextKeys.get('markdownPreviewLinkHintsVisible')).toBe(true)
  })

  it('treats an extra target root as part of the focus surface', () => {
    const { contextKeys, extraRoot, state } = setup(0, true)
    expect(extraRoot).not.toBeNull()

    focusIn(extraRoot!)
    expect(contextKeys.get('markdownLinkHintsAvailable')).toBe(true)
    expect(MarkdownPreviewRegistry.getActive()).toBeDefined()

    act(() => MarkdownPreviewRegistry.getActive()!.showLinkHints('default'))
    const markers = state().linkHints.markers
    expect(markers).toHaveLength(3)
    expect(markers.some((m) => m.el === extraRoot!.querySelector('a'))).toBe(true)

    focusOut(extraRoot!)
    expect(contextKeys.get('markdownLinkHintsAvailable')).toBe(false)
    expect(MarkdownPreviewRegistry.getActive()).toBeUndefined()
  })

  it('clears and restores availability when another document becomes active', () => {
    const { contextKeys, root } = setup()
    focusIn(root)
    expect(contextKeys.get('markdownLinkHintsAvailable')).toBe(true)

    const auxDocument = document.implementation.createHTMLDocument('aux')
    const mainRegistration = registerWorkbenchDocument(document)
    const auxRegistration = registerWorkbenchDocument(auxDocument)
    try {
      setActiveWorkbenchDocument(auxDocument)
      expect(contextKeys.get('markdownLinkHintsAvailable')).toBe(false)
      expect(MarkdownPreviewRegistry.getActive()).toBeUndefined()

      setActiveWorkbenchDocument(document)
      // The main document kept focus on the reader root.
      expect(contextKeys.get('markdownLinkHintsAvailable')).toBe(true)
      expect(MarkdownPreviewRegistry.getActive()).toBeDefined()
    } finally {
      auxRegistration.dispose()
      mainRegistration.dispose()
    }
  })
})
