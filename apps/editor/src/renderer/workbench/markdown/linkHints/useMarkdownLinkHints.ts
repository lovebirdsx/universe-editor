/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  useMarkdownLinkHints — vimium-style keyboard navigation for markdown readers.
 *  Press the trigger key, every visible link gets a short overlaid label; type
 *  the label to follow that link. The trigger picks the target: `f` opens in
 *  place, `Shift+F` to the side (Ctrl/Cmd+click) and `Alt+F` in a new auxiliary
 *  window (Alt+click).
 *
 *  Elements carrying `data-hint-keys` (comma-separated, first = displayed) join
 *  the same hint mode with their own fixed keys — e.g. Mermaid controls expose
 *  i / o / r / e. Activation re-dispatches a synthetic `click` on the target, so
 *  every target reuses its existing click behaviour verbatim.
 *
 *  While hints are showing the hook owns the keyboard at the window capture
 *  phase (ahead of the workbench keybinding dispatcher), so letters filter labels
 *  instead of reaching the page.
 *--------------------------------------------------------------------------------------------*/

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import { isElementLike } from '@universe-editor/workbench-ui'
import type { OpenTarget } from '../../../services/editor/openTarget.js'
import { dismissLinkDetails } from '../../linkDetails/linkDetailsEvents.js'
import { DEFAULT_HINT_CHARS, generateHintLabels } from './markdownLinkHints.js'

export interface LinkHintMarker {
  /** Label rendered over the target (the first key). */
  readonly label: string
  /** All keys that select this target; aliases keep standard shortcuts working. */
  readonly keys: readonly string[]
  /** Viewport coordinates (the overlay is position:fixed). */
  readonly left: number
  readonly top: number
  readonly el: HTMLElement
}

interface MarkerRecord {
  readonly marker: LinkHintMarker
  readonly root: HTMLElement
}

export interface MarkdownLinkHintsState {
  readonly active: boolean
  readonly typed: string
  /** Markers still matching the typed prefix (what the overlay renders). */
  readonly markers: readonly LinkHintMarker[]
  show(target: OpenTarget): void
  hide(): void
}

interface HintTarget {
  readonly el: HTMLElement
  /** Explicit keys; undefined means "generate a vimium label". */
  readonly keys: readonly string[] | undefined
}

const HINT_TARGET_SELECTOR = 'a[href], [data-hint-keys], [data-mermaid-subgraph-toggle]'
const HINT_DESCENDANT_SELECTOR = 'a[href], [data-hint-keys]'

function parseExplicitKeys(el: Element): readonly string[] | undefined {
  const raw = el.getAttribute('data-hint-keys')
  if (raw === null) return undefined
  const keys = raw
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0)
  return keys.length > 0 ? keys : undefined
}

function isDisabled(el: HTMLElement): boolean {
  return (el as unknown as { disabled?: unknown }).disabled === true
}

function isRectVisible(rect: DOMRect, viewport: DOMRect): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false
  return (
    rect.bottom > viewport.top &&
    rect.top < viewport.bottom &&
    rect.right > viewport.left &&
    rect.left < viewport.right
  )
}

function clampToViewport(rect: DOMRect, viewport: DOMRect): { left: number; top: number } {
  return {
    left: Math.max(rect.left, viewport.left),
    top: Math.max(rect.top, viewport.top),
  }
}

function collectHintTargetsIn(root: HTMLElement, containerRect: DOMRect): HintTarget[] {
  const candidates: HintTarget[] = []
  for (const node of root.querySelectorAll(HINT_TARGET_SELECTOR)) {
    if (!isElementLike(node)) continue
    const el = node as HTMLElement
    if (isDisabled(el)) continue
    const keys = parseExplicitKeys(el)
    // A `[data-hint-keys]` node with no usable key is not a target; an anchor
    // without the attribute is.
    if (el.hasAttribute('data-hint-keys') && keys === undefined) continue
    // A collapsed node can carry an inner link: one hint on the link is enough,
    // an overlapping toggle hint would fight it for the same spot.
    if (
      el.hasAttribute('data-mermaid-subgraph-toggle') &&
      el.querySelector(HINT_DESCENDANT_SELECTOR) !== null
    ) {
      continue
    }
    if (!isRectVisible(el.getBoundingClientRect(), containerRect)) continue
    candidates.push({ el, keys })
  }
  return selectActionTargets(root, candidates)
}

/** Exported for tests: the shape check also accepts elements from an auxiliary
 *  window's realm, where `instanceof` would be false. */
export function collectHintTargets(root: HTMLElement): HintTarget[] {
  return collectHintTargetsIn(root, root.getBoundingClientRect())
}

interface HintTargetGroup {
  readonly root: HTMLElement
  readonly viewportRect: DOMRect
  readonly targets: HintTarget[]
}

function resolveTargetRoots(
  root: HTMLElement | null,
  extraRootRefs: readonly MutableRefObject<HTMLElement | null>[] | undefined,
): HTMLElement[] {
  const roots: HTMLElement[] = []
  if (root !== null) roots.push(root)
  for (const ref of extraRootRefs ?? []) {
    const extra = ref.current
    if (extra !== null && !roots.includes(extra)) roots.push(extra)
  }
  return roots
}

/**
 * Fixed action keys (i / o / r / e) repeat across diagrams, so only the group
 * the user is looking at may contribute them: the one holding focus, otherwise
 * the one nearest the reader's viewport centre. Links stay global.
 */
function selectActionTargets(root: HTMLElement, candidates: HintTarget[]): HintTarget[] {
  const anchors = candidates.filter((target) => target.keys === undefined)
  const actions = candidates.filter((target) => target.keys !== undefined)
  if (actions.length === 0) return anchors
  const groups = new Map<Element, HintTarget[]>()
  for (const target of actions) {
    const group = target.el.closest('[data-hint-group]') ?? root
    const list = groups.get(group)
    if (list === undefined) groups.set(group, [target])
    else list.push(target)
  }
  if (groups.size <= 1) return [...anchors, ...actions]

  const active = root.ownerDocument.activeElement
  if (active !== null) {
    for (const [group, list] of groups) {
      if (group === active || group.contains(active)) return [...anchors, ...list]
    }
  }

  const rect = root.getBoundingClientRect()
  const centerX = (rect.left + rect.right) / 2
  const centerY = (rect.top + rect.bottom) / 2
  let nearest: HintTarget[] | undefined
  let nearestDistance = Number.POSITIVE_INFINITY
  for (const [group, list] of groups) {
    const groupRect = group.getBoundingClientRect()
    const distance = Math.hypot(
      groupRect.left + groupRect.width / 2 - centerX,
      groupRect.top + groupRect.height / 2 - centerY,
    )
    if (distance < nearestDistance) {
      nearest = list
      nearestDistance = distance
    }
  }
  return [...anchors, ...(nearest ?? actions)]
}

function activate(el: HTMLElement, target: OpenTarget): void {
  const EventCtor = el.ownerDocument.defaultView?.MouseEvent ?? MouseEvent
  const side = target === 'side'
  el.dispatchEvent(
    new EventCtor('click', {
      bubbles: true,
      cancelable: true,
      ctrlKey: side,
      metaKey: side,
      altKey: target === 'newWindow',
    }),
  )
}

/** Keys arriving inside a foreign renderer modal belong to that dialog; the
 *  reader must stop owning the keyboard. A dialog that contains this hook's
 *  root is its own (the expanded Mermaid viewer handles its own hints). */
function isInsideForeignRendererDialog(
  target: EventTarget | null,
  root: HTMLElement | null,
): boolean {
  let el: Element | null = isElementLike(target) ? target : null
  while (el) {
    if (el.getAttribute?.('data-renderer-dialog') !== null) {
      return root === null || !el.contains(root)
    }
    const parent = el.parentElement
    el = isElementLike(parent) ? parent : null
  }
  return false
}

export function useMarkdownLinkHints<T extends HTMLElement>(
  rootRef: MutableRefObject<T | null>,
  /** Changes whenever the rendered content changes; live hints re-anchor to
   *  their surviving targets instead of dismissing (streaming chat content
   *  grows below them). */
  contentSignature?: unknown,
  /** Extra visible regions whose anchors join the same hint pass (e.g. a pinned
   *  bar rendered outside the scroll container). Each region clips its own
   *  targets and clamps its own marker positions. */
  extraRootRefs?: readonly MutableRefObject<HTMLElement | null>[],
): MarkdownLinkHintsState {
  const [active, setActive] = useState(false)
  const [typed, setTyped] = useState('')
  const [markers, setMarkers] = useState<readonly LinkHintMarker[]>([])

  const extraRootRefsRef = useRef(extraRootRefs)
  extraRootRefsRef.current = extraRootRefs

  // Mirror render state into refs so the capture-phase listener (registered once
  // per activation) always reads current values without re-subscribing.
  const allMarkersRef = useRef<readonly MarkerRecord[]>([])
  const typedRef = useRef('')
  const openTargetRef = useRef<OpenTarget>('default')
  const activeRef = useRef(false)
  activeRef.current = active

  const hide = useCallback(() => {
    setActive(false)
    setTyped('')
    setMarkers([])
    allMarkersRef.current = []
    typedRef.current = ''
  }, [])

  const show = useCallback(
    (target: OpenTarget) => {
      const root = rootRef.current
      if (!root) return
      const groups: HintTargetGroup[] = resolveTargetRoots(root, extraRootRefsRef.current).map(
        (targetRoot) => {
          const viewportRect = targetRoot.getBoundingClientRect()
          return {
            root: targetRoot,
            viewportRect,
            targets: collectHintTargetsIn(targetRoot, viewportRect),
          }
        },
      )
      const targets = groups.flatMap((group) => group.targets)
      if (targets.length === 0) return
      dismissLinkDetails(root.ownerDocument)
      const linkCount = targets.filter((target) => target.keys === undefined).length
      const labels = generateHintLabels(linkCount, DEFAULT_HINT_CHARS)
      let linkIndex = 0
      const next: LinkHintMarker[] = []
      const records: MarkerRecord[] = []
      for (const group of groups) {
        for (const target of group.targets) {
          const keys =
            target.keys ??
            (() => {
              const label = labels[linkIndex++] ?? ''
              return label.length > 0 ? [label] : []
            })()
          if (keys.length === 0) continue
          const { left, top } = clampToViewport(
            target.el.getBoundingClientRect(),
            group.viewportRect,
          )
          const marker: LinkHintMarker = {
            label: keys[0]!,
            keys,
            left,
            top,
            el: target.el,
          }
          next.push(marker)
          records.push({ marker, root: group.root })
        }
      }
      openTargetRef.current = target
      allMarkersRef.current = records
      typedRef.current = ''
      setMarkers(next)
      setTyped('')
      setActive(true)
    },
    [rootRef],
  )

  // Content changes while hints are showing (streaming chat, virtualized rows).
  // Re-anchor the surviving targets instead of dismissing: their labels stay
  // valid as long as the elements still exist in their root's viewport.
  const reanchor = useCallback(() => {
    const records = allMarkersRef.current
    if (records.length === 0) return
    const nextRecords: MarkerRecord[] = []
    let positionsChanged = false
    for (const record of records) {
      const { marker, root } = record
      if (!root.isConnected || !marker.el.isConnected) continue
      if (isDisabled(marker.el)) continue
      const viewportRect = root.getBoundingClientRect()
      const elRect = marker.el.getBoundingClientRect()
      if (!isRectVisible(elRect, viewportRect)) continue
      const { left, top } = clampToViewport(elRect, viewportRect)
      if (left === marker.left && top === marker.top) {
        nextRecords.push(record)
        continue
      }
      positionsChanged = true
      nextRecords.push({ root, marker: { ...marker, left, top } })
    }
    if (nextRecords.length === 0) {
      hide()
      return
    }
    const dropped = nextRecords.length !== records.length
    allMarkersRef.current = nextRecords
    const prefix = typedRef.current
    const nextVisible =
      prefix.length === 0
        ? nextRecords.map((record) => record.marker)
        : nextRecords
            .filter((record) => record.marker.keys.some((key) => key.startsWith(prefix)))
            .map((record) => record.marker)
    if (prefix.length > 0 && nextVisible.length === 0) {
      hide()
      return
    }
    if (!dropped && !positionsChanged) return
    setMarkers(nextVisible)
  }, [hide])

  useLayoutEffect(() => {
    if (activeRef.current) reanchor()
  }, [contentSignature, reanchor])

  // Let the inline Mermaid toolbar stay visible while its keys are on show.
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    if (active) root.setAttribute('data-hint-mode', '')
    else root.removeAttribute('data-hint-mode')
    return () => root.removeAttribute('data-hint-mode')
  }, [active, rootRef])

  // Own the keyboard while hints are showing: letters filter, Backspace pops,
  // Escape (and any non-hint key) dismisses. Capture phase so editor keybindings
  // never see these keys.
  useEffect(() => {
    if (!active) return
    const onKeyDown = (e: KeyboardEvent): void => {
      // IME composition owns the keystroke; never treat a composed letter as a
      // hint (matches the Vim dispatcher's own composing guard).
      if (e.isComposing) return
      // A foreign modal opened on top (expanded Mermaid viewer) owns the
      // keyboard; this hook's own modal keeps its hints alive.
      if (isInsideForeignRendererDialog(e.target, rootRef.current)) {
        hide()
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        hide()
        return
      }
      if (e.key === 'Backspace') {
        e.preventDefault()
        e.stopPropagation()
        const next = typedRef.current.slice(0, -1)
        typedRef.current = next
        setTyped(next)
        return
      }
      if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return
      const ch = e.key.toLowerCase()
      const next = typedRef.current + ch
      const matches = allMarkersRef.current
        .map((record) => record.marker)
        .filter((m) => m.keys.some((key) => key.startsWith(next)))
      if (matches.length === 0) {
        // A key outside the hint alphabet cancels the mode (vimium behaviour).
        e.preventDefault()
        e.stopPropagation()
        hide()
        return
      }
      e.preventDefault()
      e.stopPropagation()
      if (matches.length === 1) {
        const el = matches[0]!.el
        const openTarget = openTargetRef.current
        hide()
        activate(el, openTarget)
        return
      }
      typedRef.current = next
      setTyped(next)
      setMarkers(matches)
    }

    // Stale positions are worse than no hints: dismiss on scroll/resize/blur.
    // Listen on the root's own document/window: the preview may live in an
    // auxiliary window, whose events never reach the main document.
    //
    // The keyboard listener sits on the WINDOW capture phase, ahead of the
    // workbench's document-capture keybinding dispatcher (registered before this
    // hook mounts). On the document, the dispatcher won the capture phase and a
    // hint label like `a` also ran the chat timeline's bare-`a` scroll-to-top
    // command before the label was applied.
    const dismiss = (): void => hide()
    const root = rootRef.current
    const targetRoots = resolveTargetRoots(root, extraRootRefsRef.current)
    const doc = root?.ownerDocument ?? document
    const view = doc.defaultView ?? window
    view.addEventListener('keydown', onKeyDown, true)
    for (const targetRoot of targetRoots) {
      targetRoot.addEventListener('scroll', dismiss, { passive: true })
      // Zooming the expanded Mermaid viewer transforms the content instead of
      // scrolling, so wheel must invalidate the viewport snapshots too.
      targetRoot.addEventListener('wheel', dismiss, { passive: true })
    }
    view.addEventListener('resize', dismiss)
    view.addEventListener('blur', dismiss)
    return () => {
      view.removeEventListener('keydown', onKeyDown, true)
      for (const targetRoot of targetRoots) {
        targetRoot.removeEventListener('scroll', dismiss)
        targetRoot.removeEventListener('wheel', dismiss)
      }
      view.removeEventListener('resize', dismiss)
      view.removeEventListener('blur', dismiss)
    }
  }, [active, hide, rootRef])

  return { active, typed, markers, show, hide }
}
