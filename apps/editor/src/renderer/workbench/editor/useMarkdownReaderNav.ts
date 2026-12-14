/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  useMarkdownReaderNav — the shared vimium-style keyboard navigation wiring for
 *  any markdown *reading* surface (the file preview and the built-in doc center).
 *  It owns: the three context keys the navigation Action2s gate on
 *  (markdownPreviewFocused / …FindVisible / …LinkHintsVisible), the link-hints,
 *  scroll/history and find hooks, the `?` help overlay state, and the
 *  IMarkdownPreviewController registered in MarkdownPreviewRegistry (so the
 *  find / link-hint / help commands route to whichever surface holds focus).
 *
 *  Both consumers render the returned `find` / `linkHints` / help state into the
 *  same MarkdownPreviewEditor.module.css overlays. The registry key is the
 *  surface's own resource URI (source file for the preview, universe:/doc/… for
 *  the doc center), so the two never collide.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { Emitter, ICommandService, IContextKeyService, type URI } from '@universe-editor/platform'
import { isElementLike, requestOwnerFrame } from '@universe-editor/workbench-ui'
import {
  MarkdownPreviewRegistry,
  type IMarkdownPreviewController,
} from '../../services/editor/MarkdownPreviewRegistry.js'
import {
  isElementFocusedInActiveDocument,
  isWorkbenchDocumentActive,
  onDidChangeActiveWorkbenchDocument,
} from '../../services/windows/workbenchDocuments.js'
import { createExclusiveBooleanContextKey } from '../contextKeyOwnership.js'
import { findMarkdownAnchor } from '../markdown/markdownAnchors.js'
import { collectEntries, lineForPreviewTop, previewTopForLine } from './previewScrollMap.js'
import { useFindInContainer, type FindInContainerState } from './useFindInContainer.js'
import { useMarkdownKeyboardNav } from './useMarkdownKeyboardNav.js'
import {
  useMarkdownLinkHints,
  type MarkdownLinkHintsState,
} from '../markdown/linkHints/useMarkdownLinkHints.js'
import { useEditorGroup } from './EditorGroupContext.js'
import { isEditorActivationPreservingFocus } from './editorTabsFocus.js'
import { useService } from '../useService.js'

// How long to keep retrying an anchor reveal while late content (mermaid, code
// colorization) grows the document height. Mirrors the preview's restore window.
const ANCHOR_REVEAL_WINDOW_MS = 600

export interface MarkdownReaderNavOptions<T extends HTMLElement> {
  readonly rootRef: MutableRefObject<T | null>
  /** Unique registry key for this surface (source file URI or universe:/doc/… URI). */
  readonly registryUri: URI
  /** Changes whenever the rendered content changes, so find re-scans matches. */
  readonly contentSignature: unknown
  /** True when this surface is the active editor, so it grabs keyboard focus. */
  readonly isActiveEditor: boolean
}

export interface MarkdownReaderNavState {
  readonly find: FindInContainerState
  readonly linkHints: MarkdownLinkHintsState
  readonly helpVisible: boolean
  closeHelp(): void
}

export function useMarkdownReaderNav<T extends HTMLElement>({
  rootRef,
  registryUri,
  contentSignature,
  isActiveEditor,
}: MarkdownReaderNavOptions<T>): MarkdownReaderNavState {
  const contextKeyService = useService(IContextKeyService)
  const commandService = useService(ICommandService)
  // The owning group identifies this surface across windows: the registry must
  // resolve focus/outline handles to the same window the component lives in.
  const group = useEditorGroup()
  const groupId = group?.id

  // Create the handles without a default value: passing one makes createKey set
  // the key during render, whose onDidChangeContext fire would trigger a setState
  // in menu components while this one is rendering. Initialize in the mount effect.
  const findVisibleKey = useMemo(
    () => createExclusiveBooleanContextKey(contextKeyService, 'markdownPreviewFindVisible'),
    [contextKeyService],
  )
  const focusedKey = useMemo(
    () => createExclusiveBooleanContextKey(contextKeyService, 'markdownPreviewFocused'),
    [contextKeyService],
  )
  const linkHintsVisibleKey = useMemo(
    () => createExclusiveBooleanContextKey(contextKeyService, 'markdownPreviewLinkHintsVisible'),
    [contextKeyService],
  )
  // Generic availability key for the `f` / `F` link-hint commands. The reader
  // surfaces also use it (instead of the find-only `markdownPreviewFocused`) so
  // any markdown host — preview, doc center, trigger report, chat, extension
  // README — opts in the same way.
  const linkHintsAvailableKey = useMemo(
    () => createExclusiveBooleanContextKey(contextKeyService, 'markdownLinkHintsAvailable'),
    [contextKeyService],
  )
  useEffect(() => {
    findVisibleKey.seed(false)
    focusedKey.seed(false)
    linkHintsVisibleKey.seed(false)
    linkHintsAvailableKey.seed(false)
    return () => {
      findVisibleKey.dispose()
      focusedKey.dispose()
      linkHintsVisibleKey.dispose()
      linkHintsAvailableKey.dispose()
    }
  }, [findVisibleKey, focusedKey, linkHintsVisibleKey, linkHintsAvailableKey])

  const linkHints = useMarkdownLinkHints(rootRef)
  const linkHintsRef = useRef(linkHints)
  linkHintsRef.current = linkHints
  useEffect(() => {
    linkHintsVisibleKey.setOwned(linkHints.active)
  }, [linkHints.active, linkHintsVisibleKey])

  const [helpVisible, setHelpVisible] = useState(false)
  // Stable handle so the controller (registered keyed on the URI) can toggle help
  // without re-running its effect on every help-state change.
  const toggleHelpRef = useRef(() => setHelpVisible((v) => !v))

  // Vimium-style scroll / history keys. Disabled while link hints own the
  // keyboard so the two never contend; H/L route to the history commands.
  useMarkdownKeyboardNav(
    rootRef,
    {
      goBack: () => void commandService.executeCommand('workbench.action.goBack'),
      goForward: () => void commandService.executeCommand('workbench.action.goForward'),
    },
    !linkHints.active,
  )

  const find = useFindInContainer(
    rootRef,
    contentSignature,
    { hlAll: 'md-find-match', hlCurrent: 'md-find-match-current' },
    (open) => {
      // A find opened/closed in a background window must not re-enable the
      // shared keys for the window the user is actually looking at. Scope by
      // document rather than element focus: a title-bar button takes focus
      // before its action runs, yet the find still belongs to the active window.
      if (isWorkbenchDocumentActive(rootRef.current?.ownerDocument)) findVisibleKey.setOwned(open)
    },
  )
  // Stable handle for the controller's find methods so registering the controller
  // (keyed on the URI) doesn't churn on every find state change.
  const findRef = useRef(find)
  findRef.current = find

  // Focus the scroll container whenever this surface becomes the active editor,
  // so arrow / vim keys scroll it immediately (the surface is a plain div, not a
  // Monaco instance focusEditorInput() knows how to reach). While the Vim tab
  // strip holds the keyboard (h/l between tabs) it must keep it; Enter or Escape
  // re-activates the editor and lands focus here.
  const activationId = group?.activationId
  useEffect(() => {
    if (!isActiveEditor) return
    if (isEditorActivationPreservingFocus(group)) return
    rootRef.current?.focus()
  }, [isActiveEditor, rootRef, group, activationId])

  // Register the controller so the find / link-hint / help commands (routed via
  // MarkdownPreviewRegistry.getActive()) reach whichever surface holds focus.
  const keyStr = registryUri.toString()
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const onDidScroll = new Emitter<void>()
    const controller: IMarkdownPreviewController = {
      scrollToLine: (line: number) => {
        el.scrollTop = previewTopForLine(collectEntries(el), line)
      },
      scrollToAnchor: (anchor: string) => revealAnchor(el, anchor),
      getTopVisibleLine: () => {
        const entries = collectEntries(el)
        return entries.length === 0 ? undefined : lineForPreviewTop(entries, el.scrollTop)
      },
      isScrolledToBottom: () => el.scrollHeight - el.clientHeight - el.scrollTop <= 2,
      focus: () => el.focus(),
      onDidScroll: onDidScroll.event,
      openFind: () => findRef.current.open(),
      closeFind: () => {
        findRef.current.close()
        el.focus({ preventScroll: true })
      },
      findNext: () => findRef.current.next(),
      findPrev: () => findRef.current.prev(),
      showLinkHints: (target) => linkHintsRef.current.show(target),
      hideLinkHints: () => linkHintsRef.current.hide(),
      toggleHelp: () => toggleHelpRef.current(),
    }
    const fire = () => onDidScroll.fire()
    el.addEventListener('scroll', fire, { passive: true })

    const release = (): void => {
      if (linkHintsRef.current.active) linkHintsRef.current.hide()
      focusedKey.setOwned(false)
      linkHintsAvailableKey.setOwned(false)
      linkHintsVisibleKey.setOwned(false)
      findVisibleKey.setOwned(false)
      MarkdownPreviewRegistry.clearActive(controller)
    }
    const syncActive = (): void => {
      if (isElementFocusedInActiveDocument(el)) {
        focusedKey.setOwned(true)
        linkHintsAvailableKey.setOwned(true)
        // Find can stay open without keyboard focus in the same window; when
        // this window becomes active again, restore the key from real state.
        findVisibleKey.setOwned(findRef.current.visible)
        MarkdownPreviewRegistry.setActive(controller, el.ownerDocument)
      } else {
        release()
      }
    }
    const onFocusIn = (): void => {
      // Focus events also fire for programmatic focus in a background window;
      // only the active document may publish keybinding-visible state.
      if (!isElementFocusedInActiveDocument(el)) return
      focusedKey.setOwned(true)
      linkHintsAvailableKey.setOwned(true)
      MarkdownPreviewRegistry.setActive(controller, el.ownerDocument)
    }
    const onFocusOut = (e: FocusEvent): void => {
      const next = e.relatedTarget
      if (isElementLike(next) && el.contains(next)) return
      // Focus entering a portal (the expanded Mermaid viewer) leaves the
      // reader; hints must stop owning the keyboard before that dialog reads it.
      if (linkHintsRef.current.active) linkHintsRef.current.hide()
      // Find deliberately survives focus leaving the reader (F3 / Escape still
      // target it), so do not clear findVisible here.
      focusedKey.setOwned(false)
      linkHintsAvailableKey.setOwned(false)
      linkHintsVisibleKey.setOwned(false)
      MarkdownPreviewRegistry.clearActive(controller)
    }
    el.addEventListener('focusin', onFocusIn)
    el.addEventListener('focusout', onFocusOut)
    const activeSub = onDidChangeActiveWorkbenchDocument(syncActive)

    // The auto-focus effect above runs before this one on mount, so its
    // el.focus() fires `focusin` before this listener exists. Reconcile once: if
    // the container already holds focus, mark it active immediately.
    syncActive()

    MarkdownPreviewRegistry.register(registryUri, controller, {
      groupId,
      ownerDocument: el.ownerDocument,
    })
    return () => {
      el.removeEventListener('scroll', fire)
      el.removeEventListener('focusin', onFocusIn)
      el.removeEventListener('focusout', onFocusOut)
      activeSub.dispose()
      release()
      MarkdownPreviewRegistry.unregister(registryUri, controller)
      onDidScroll.dispose()
    }
    // registryUri is addressed by its string form; keyStr keeps the effect stable
    // across URI instances that stringify equal.
  }, [
    keyStr,
    focusedKey,
    findVisibleKey,
    linkHintsAvailableKey,
    linkHintsVisibleKey,
    rootRef,
    groupId,
  ])

  return { find, linkHints, helpVisible, closeHelp: () => setHelpVisible(false) }
}

function revealAnchor(root: HTMLElement, anchor: string): void {
  const startedAt = Date.now()
  const tryReveal = (): void => {
    const target = findMarkdownAnchor(root, anchor)
    if (target) {
      target.scrollIntoView({ block: 'start', behavior: 'smooth' })
      return
    }
    if (Date.now() - startedAt < ANCHOR_REVEAL_WINDOW_MS) {
      // 预览可能已在辅助窗口：帧必须排到它所属的 window。
      requestOwnerFrame(root, tryReveal)
    }
  }
  tryReveal()
}
