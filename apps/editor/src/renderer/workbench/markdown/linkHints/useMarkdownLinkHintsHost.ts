/*---------------------------------------------------------------------------------------------
 *  useMarkdownLinkHintsHost — wires any markdown *reading* surface that does not
 *  use `useMarkdownReaderNav` (AI chat, extension README, …) into the shared
 *  link-hints commands: it owns the focus/active registration every surface
 *  needs, publishes the `markdownLinkHintsAvailable` context key the `f` / `F`
 *  Action2s gate on, and delegates `show` / `hide` through
 *  `MarkdownPreviewRegistry.getActive()`.
 *
 *  The container must be the scroll element (or contain the anchors) and must be
 *  focusable, exactly like the preview root: focusin/focusout is what makes the
 *  surface "active" for the global commands. No opening logic lives here — the
 *  hint hook re-dispatches a synthetic click on the anchor, reusing SafeLink.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useMemo, useRef, type MutableRefObject } from 'react'
import { Emitter, IContextKeyService, type URI } from '@universe-editor/platform'
import { isElementLike } from '@universe-editor/workbench-ui'
import {
  MarkdownPreviewRegistry,
  type IMarkdownPreviewController,
} from '../../../services/editor/MarkdownPreviewRegistry.js'
import {
  isElementFocusedInActiveDocument,
  onDidChangeActiveWorkbenchDocument,
} from '../../../services/windows/workbenchDocuments.js'
import { createExclusiveBooleanContextKey } from '../../contextKeyOwnership.js'
import { useService } from '../../useService.js'
import { useMarkdownLinkHints, type MarkdownLinkHintsState } from './useMarkdownLinkHints.js'

// A registered controller must expose `onDidScroll`; a link-hints-only host has
// no outline to feed, so one shared inert emitter keeps the boilerplate tiny.
const NO_OP_SCROLL = new Emitter<void>()

export interface MarkdownLinkHintsHostOptions<T extends HTMLElement> {
  readonly rootRef: MutableRefObject<T | null>
  /** Unique registry key for this surface (session id, extension id, …). */
  readonly registryUri: URI
  /** Changes whenever the rendered content changes (dismisses stale hints). */
  readonly contentSignature?: unknown
}

export interface MarkdownLinkHintsHostState {
  readonly linkHints: MarkdownLinkHintsState
}

export function useMarkdownLinkHintsHost<T extends HTMLElement>({
  rootRef,
  registryUri,
  contentSignature,
}: MarkdownLinkHintsHostOptions<T>): MarkdownLinkHintsHostState {
  const contextKeyService = useService(IContextKeyService)
  // Create without a default: passing one sets the key during render, whose
  // change event can trigger a setState in another component mid-render.
  const availableKey = useMemo(
    () => createExclusiveBooleanContextKey(contextKeyService, 'markdownLinkHintsAvailable'),
    [contextKeyService],
  )
  // Suppresses the `f` / `F` commands while hints are up so their letters reach
  // the hint filter instead of re-opening (or, for `f`, being consumed twice).
  const visibleKey = useMemo(
    () => createExclusiveBooleanContextKey(contextKeyService, 'markdownPreviewLinkHintsVisible'),
    [contextKeyService],
  )
  useEffect(() => {
    availableKey.seed(false)
    visibleKey.seed(false)
    return () => {
      availableKey.dispose()
      visibleKey.dispose()
    }
  }, [availableKey, visibleKey])

  const linkHints = useMarkdownLinkHints(rootRef, contentSignature)
  const linkHintsRef = useRef(linkHints)
  linkHintsRef.current = linkHints
  useEffect(() => {
    visibleKey.setOwned(linkHints.active)
  }, [linkHints.active, visibleKey])

  const keyStr = registryUri.toString()
  // The effect must stay keyed on the string form, not the URI instance:
  // callers may rebuild the URI each render, and re-running the registration
  // would release (hide) live hints. The ref still sees the latest instance.
  const registryUriRef = useRef(registryUri)
  registryUriRef.current = registryUri
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const uri = registryUriRef.current
    const controller: IMarkdownPreviewController = {
      scrollToLine: () => {},
      scrollToAnchor: () => {},
      getTopVisibleLine: () => undefined,
      isScrolledToBottom: () => false,
      focus: () => el.focus(),
      onDidScroll: NO_OP_SCROLL.event,
      openFind: () => {},
      closeFind: () => {},
      findNext: () => {},
      findPrev: () => {},
      showLinkHints: (target) => linkHintsRef.current.show(target),
      hideLinkHints: () => linkHintsRef.current.hide(),
      toggleHelp: () => {},
    }
    const release = (): void => {
      if (linkHintsRef.current.active) linkHintsRef.current.hide()
      availableKey.setOwned(false)
      visibleKey.setOwned(false)
      MarkdownPreviewRegistry.clearActive(controller)
    }
    const syncActive = (): void => {
      if (isElementFocusedInActiveDocument(el)) {
        availableKey.setOwned(true)
        MarkdownPreviewRegistry.setActive(controller, el.ownerDocument)
      } else {
        release()
      }
    }
    const onFocusIn = (): void => {
      // Focus events also fire for programmatic focus in a background window;
      // only the active document may publish keybinding-visible state.
      if (!isElementFocusedInActiveDocument(el)) return
      availableKey.setOwned(true)
      MarkdownPreviewRegistry.setActive(controller, el.ownerDocument)
    }
    const onFocusOut = (e: FocusEvent): void => {
      const next = e.relatedTarget
      if (isElementLike(next) && el.contains(next)) return
      // A portal (expanded Mermaid viewer) moves focus outside the reader;
      // release the keyboard before that dialog handles it.
      release()
    }
    el.addEventListener('focusin', onFocusIn)
    el.addEventListener('focusout', onFocusOut)
    const activeSub = onDidChangeActiveWorkbenchDocument(syncActive)

    // The ref may already hold focus on mount (activation focus runs first), so
    // the focusin listener would miss it. Reconcile once.
    syncActive()

    MarkdownPreviewRegistry.register(uri, controller, {
      ownerDocument: el.ownerDocument,
    })
    return () => {
      el.removeEventListener('focusin', onFocusIn)
      el.removeEventListener('focusout', onFocusOut)
      activeSub.dispose()
      release()
      MarkdownPreviewRegistry.unregister(uri, controller)
    }
    // `keyStr` keeps the effect stable across URI instances that stringify equal;
    // depending on `registryUri` itself would re-register (and now release the
    // hints) on every parent render.
  }, [keyStr, availableKey, visibleKey, rootRef])

  return { linkHints }
}
