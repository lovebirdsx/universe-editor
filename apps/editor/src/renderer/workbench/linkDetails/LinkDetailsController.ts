import type { LinkAnchorRect } from './linkDetailsPlacement.js'
import { selectLinkAnchorRect } from './linkDetailsPlacement.js'
import { LINK_DETAILS_DISMISS_EVENT } from './linkDetailsEvents.js'
import { findLinkDetailsSurface, onLinkDetailsContentChanged } from './linkDetailsRegistry.js'
import type { LinkDetails, LinkDetailsSurface } from './types.js'
import { isEditableTarget } from '../domUtils.js'

export const LINK_DETAILS_HOVER_DELAY_MS = 350
export const LINK_DETAILS_HIDE_GRACE_MS = 200
export const LINK_DETAILS_RESOLVE_NOTICE_MS = 300

const CARD_SELECTOR = '[data-link-details-card]'

export interface LinkDetailsCardState {
  readonly id: number
  readonly anchor: HTMLAnchorElement
  readonly details: LinkDetails
  readonly anchorRect: LinkAnchorRect
  readonly resolving: boolean
}

interface LinkHit {
  readonly anchor: HTMLAnchorElement
  readonly surface: LinkDetailsSurface
}

interface PointerPoint {
  readonly x: number
  readonly y: number
}

/**
 * One controller per window owns the only link card. Surfaces register their
 * reading root separately; the controller delegates pointer and focus events so
 * links behave the same in every reader without per-surface event wiring.
 */
export class LinkDetailsController {
  private state: LinkDetailsCardState | null = null
  private readonly listeners = new Set<() => void>()
  private readonly disposers: (() => void)[] = []

  private pointerAnchor: HTMLAnchorElement | undefined
  private pointerPoint: PointerPoint | undefined
  private focusedAnchor: HTMLAnchorElement | undefined
  private suppressedAnchor: HTMLAnchorElement | undefined
  private cardHovered = false

  private showTimer: ReturnType<typeof setTimeout> | undefined
  private hideTimer: ReturnType<typeof setTimeout> | undefined
  private resolveTimer: ReturnType<typeof setTimeout> | undefined
  private pending: LinkHit | undefined
  private pendingPoint: PointerPoint | undefined

  private activeSurface: LinkDetailsSurface | undefined
  private baseSignature = ''
  private activeText = ''
  private activeHref: string | null = null
  private resolveAbort: AbortController | undefined
  private resolveToken = 0
  private cardSequence = 0
  private mutationObserver: MutationObserver | undefined
  private describedBy:
    | { readonly anchor: HTMLAnchorElement; readonly id: string; readonly previous: string | null }
    | undefined

  constructor(private readonly doc: Document) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  readonly getSnapshot = (): LinkDetailsCardState | null => this.state

  start(): void {
    const doc = this.doc
    doc.addEventListener('pointermove', this.onPointerMove, true)
    doc.addEventListener('mouseout', this.onMouseOut, true)
    doc.addEventListener('focusin', this.onFocusIn, true)
    doc.addEventListener('focusout', this.onFocusOut, true)
    doc.addEventListener('mousedown', this.onMouseDown, true)
    doc.addEventListener('contextmenu', this.onContextMenu, true)
    doc.addEventListener('keydown', this.onKeyDown, true)
    doc.addEventListener('scroll', this.onScroll, true)
    doc.addEventListener(LINK_DETAILS_DISMISS_EVENT, this.onDismissRequest)
    const win = doc.defaultView
    win?.addEventListener('resize', this.onResize)
    win?.addEventListener('blur', this.onWindowBlur)
    this.disposers.push(
      () => doc.removeEventListener('pointermove', this.onPointerMove, true),
      () => doc.removeEventListener('mouseout', this.onMouseOut, true),
      () => doc.removeEventListener('focusin', this.onFocusIn, true),
      () => doc.removeEventListener('focusout', this.onFocusOut, true),
      () => doc.removeEventListener('mousedown', this.onMouseDown, true),
      () => doc.removeEventListener('contextmenu', this.onContextMenu, true),
      () => doc.removeEventListener('keydown', this.onKeyDown, true),
      () => doc.removeEventListener('scroll', this.onScroll, true),
      () => doc.removeEventListener(LINK_DETAILS_DISMISS_EVENT, this.onDismissRequest),
      () => win?.removeEventListener('resize', this.onResize),
      () => win?.removeEventListener('blur', this.onWindowBlur),
      onLinkDetailsContentChanged((root) => this.onContentChanged(root)),
    )
  }

  dispose(): void {
    this.closeActive()
    this.cancelPending()
    for (const dispose of this.disposers.splice(0)) dispose()
    this.listeners.clear()
  }

  readonly onCardEnter = (): void => {
    if (!this.state) return
    this.cardHovered = true
    this.cancelPending()
    this.clearHideTimer()
  }

  readonly onCardLeave = (): void => {
    this.cardHovered = false
    if (!this.isActiveHeld()) this.scheduleHide()
  }

  private setState(next: LinkDetailsCardState | null): void {
    if (this.state === next) return
    this.state = next
    for (const listener of this.listeners) listener()
  }

  private hitTest(target: EventTarget | null): LinkHit | undefined {
    const element = elementFromTarget(target)
    if (!element || element.closest(CARD_SELECTOR)) return undefined
    const anchor = element.closest('a')
    if (!anchor || anchor.localName !== 'a') return undefined
    if (anchor.closest('[data-hint-mode]')) return undefined
    const surface = findLinkDetailsSurface(anchor)
    if (!surface) return undefined
    return { anchor: anchor as HTMLAnchorElement, surface }
  }

  // Layout changes under a resting pointer also emit mouseover; only real
  // pointer motion is a hover gesture.
  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return
    if (isCardTarget(event.target)) {
      this.pointerAnchor = undefined
      this.pointerPoint = undefined
      this.onCardEnter()
      return
    }
    if (event.buttons !== 0) {
      this.closeActive()
      this.cancelPending()
      return
    }
    const hit = this.hitTest(event.target)
    if (!hit) {
      const anchor = this.pointerAnchor
      if (!anchor) return
      this.pointerAnchor = undefined
      this.pointerPoint = undefined
      if (this.suppressedAnchor === anchor && this.focusedAnchor !== anchor) {
        this.suppressedAnchor = undefined
      }
      this.cancelPending()
      if (!this.isActiveHeld()) this.scheduleHide()
      return
    }
    if (hit.anchor === this.pointerAnchor) {
      this.pointerPoint = { x: event.clientX, y: event.clientY }
      return
    }
    this.pointerAnchor = hit.anchor
    this.pointerPoint = { x: event.clientX, y: event.clientY }
    if (this.suppressedAnchor === hit.anchor) return
    // Moving from the card back onto the link it describes keeps the card
    // alive and reuses its resolved details instead of re-running the timer.
    if (this.state?.anchor === hit.anchor) {
      this.clearHideTimer()
      this.cancelPending()
      return
    }
    // Keep the active card while the pointer crosses another link on its way
    // into the card (adjacent links). The new link only replaces it after its
    // own dwell; reaching the card cancels that pending switch.
    this.scheduleShow(hit)
  }

  private readonly onMouseOut = (event: MouseEvent): void => {
    const anchor = this.pointerAnchor
    if (!anchor) return
    const related = event.relatedTarget
    if (nodeContains(anchor, related)) return
    this.pointerAnchor = undefined
    this.pointerPoint = undefined
    if (this.suppressedAnchor === anchor && this.focusedAnchor !== anchor) {
      this.suppressedAnchor = undefined
    }
    if (isCardTarget(related)) {
      this.cardHovered = true
      this.clearHideTimer()
      this.cancelPending()
      return
    }
    this.cancelPending()
    if (!this.isActiveHeld()) this.scheduleHide()
  }

  private readonly onFocusIn = (event: FocusEvent): void => {
    const hit = this.hitTest(event.target)
    if (!hit) return
    if (this.focusedAnchor === hit.anchor) return
    this.focusedAnchor = hit.anchor
    if (this.suppressedAnchor === hit.anchor) return
    if (this.state && this.state.anchor !== hit.anchor) this.closeActive()
    this.cancelPending()
    this.showNow(hit)
  }

  private readonly onFocusOut = (event: FocusEvent): void => {
    const anchor = this.focusedAnchor
    if (!anchor) return
    const related = event.relatedTarget
    if (nodeContains(anchor, related)) return
    this.focusedAnchor = undefined
    if (this.suppressedAnchor === anchor) this.suppressedAnchor = undefined
    if (!this.isActiveHeld()) {
      this.cancelPending()
      this.scheduleHide()
    }
  }

  private readonly onMouseDown = (event: MouseEvent): void => {
    if (isCardTarget(event.target)) return
    const hit = this.hitTest(event.target)
    if (hit) this.suppressedAnchor = hit.anchor
    this.cardHovered = false
    this.closeActive()
    this.cancelPending()
  }

  private readonly onContextMenu = (event: MouseEvent): void => {
    if (isCardTarget(event.target)) return
    const hit = this.hitTest(event.target)
    if (hit) this.suppressedAnchor = hit.anchor
    this.closeActive()
    this.cancelPending()
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.isComposing) return
    if (!this.state) {
      if (this.pending || this.showTimer !== undefined) this.cancelPending()
      return
    }
    const target = event.target
    const element = elementFromTarget(target)
    if (isEditableTarget(target) || element?.closest('[data-renderer-dialog]')) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    const anchor = this.state.anchor
    this.suppressedAnchor = anchor
    this.closeActive()
  }

  private readonly onScroll = (event: Event): void => {
    if (!this.state && !this.pending && !this.showTimer) return
    const anchors = [this.state?.anchor, this.pending?.anchor, this.focusedAnchor]
    if (
      !anchors.some(
        (anchor) => anchor !== undefined && scrollMovesAnchor(event.target, anchor, this.doc),
      )
    ) {
      return
    }
    if (this.pointerAnchor) this.suppressedAnchor = this.pointerAnchor
    if (this.focusedAnchor) this.suppressedAnchor = this.focusedAnchor
    this.closeActive()
    this.cancelPending()
  }

  private readonly onResize = (): void => {
    const anchor = this.state?.anchor ?? this.pointerAnchor ?? this.focusedAnchor
    if (anchor) this.suppressedAnchor = anchor
    this.closeActive()
    this.cancelPending()
  }

  private readonly onWindowBlur = (): void => {
    this.pointerAnchor = undefined
    this.pointerPoint = undefined
    this.focusedAnchor = undefined
    this.cardHovered = false
    this.closeActive()
    this.cancelPending()
  }

  private readonly onDismissRequest = (): void => {
    const anchor = this.state?.anchor ?? this.pointerAnchor
    if (anchor) this.suppressedAnchor = anchor
    this.closeActive()
    this.cancelPending()
  }

  private scheduleShow(hit: LinkHit): void {
    this.clearShowTimer()
    this.clearHideTimer()
    this.pending = hit
    this.pendingPoint = this.pointerPoint
    const point = this.pointerPoint
    this.showTimer = setTimeout(() => {
      this.showTimer = undefined
      if (this.suppressedAnchor === hit.anchor) {
        this.cancelPending()
        return
      }
      if (this.pointerAnchor !== hit.anchor && this.focusedAnchor !== hit.anchor) {
        this.cancelPending()
        return
      }
      if (!hit.anchor.isConnected) {
        this.cancelPending()
        return
      }
      this.pending = undefined
      this.pendingPoint = undefined
      this.showNow(hit, point)
    }, LINK_DETAILS_HOVER_DELAY_MS)
  }

  private cancelPending(): void {
    this.clearShowTimer()
    this.pending = undefined
    this.pendingPoint = undefined
  }

  private showNow(hit: LinkHit, point?: PointerPoint): void {
    if (!hit.anchor.isConnected) return
    const details = hit.surface.describe(hit.anchor)
    if (!details) return
    this.closeActive()
    this.clearShowTimer()
    this.pending = undefined
    this.pendingPoint = undefined

    const id = ++this.cardSequence
    this.activeSurface = hit.surface
    this.baseSignature = signature(details)
    this.activeText = hit.anchor.textContent ?? ''
    this.activeHref = hit.anchor.getAttribute('href')
    this.applyDescribedBy(hit.anchor, `link-details-${id}`)
    this.observeAnchor(hit.anchor, hit.surface.root)

    const state: LinkDetailsCardState = {
      id,
      anchor: hit.anchor,
      details,
      anchorRect: selectLinkAnchorRect(hit.anchor, point),
      resolving: false,
    }
    this.setState(state)
    this.startResolve(hit)
  }

  private startResolve(hit: LinkHit): void {
    const resolve = hit.surface.resolve
    if (!resolve) return
    const token = ++this.resolveToken
    this.resolveAbort?.abort()
    const abort = new AbortController()
    this.resolveAbort = abort
    this.clearResolveTimer()
    this.resolveTimer = setTimeout(() => {
      this.resolveTimer = undefined
      if (token !== this.resolveToken || !this.state) return
      this.setState({ ...this.state, resolving: true })
    }, LINK_DETAILS_RESOLVE_NOTICE_MS)

    void Promise.resolve()
      .then(() => resolve(hit.anchor, abort.signal))
      .then((resolved) => {
        if (token !== this.resolveToken || abort.signal.aborted) return
        this.clearResolveTimer()
        if (!this.state || this.state.anchor !== hit.anchor) return
        this.setState({
          ...this.state,
          ...(resolved ? { details: resolved } : {}),
          resolving: false,
        })
      })
      .catch(() => {
        if (token !== this.resolveToken || abort.signal.aborted) return
        this.clearResolveTimer()
        if (!this.state) return
        this.setState({ ...this.state, resolving: false })
      })
  }

  private scheduleHide(): void {
    this.clearHideTimer()
    this.hideTimer = setTimeout(() => {
      this.hideTimer = undefined
      if (this.isActiveHeld()) return
      this.closeActive()
    }, LINK_DETAILS_HIDE_GRACE_MS)
  }

  private isActiveHeld(): boolean {
    const anchor = this.state?.anchor
    if (!anchor) return false
    return this.pointerAnchor === anchor || this.focusedAnchor === anchor || this.cardHovered
  }

  private closeActive(): void {
    this.clearResolveTimer()
    this.resolveAbort?.abort()
    this.resolveAbort = undefined
    this.resolveToken++
    this.mutationObserver?.disconnect()
    this.mutationObserver = undefined
    this.clearDescribedBy()
    this.activeSurface = undefined
    this.baseSignature = ''
    this.activeText = ''
    this.activeHref = null
    this.cardHovered = false
    this.clearHideTimer()
    this.setState(null)
  }

  private applyDescribedBy(anchor: HTMLAnchorElement, id: string): void {
    this.clearDescribedBy()
    const previous = anchor.getAttribute('aria-describedby')
    const tokens = previous?.split(/\s+/).filter((token) => token.length > 0) ?? []
    if (!tokens.includes(id)) tokens.push(id)
    anchor.setAttribute('aria-describedby', tokens.join(' '))
    this.describedBy = { anchor, id, previous }
  }

  private clearDescribedBy(): void {
    const described = this.describedBy
    if (!described) return
    this.describedBy = undefined
    if (described.previous === null) described.anchor.removeAttribute('aria-describedby')
    else described.anchor.setAttribute('aria-describedby', described.previous)
  }

  private observeAnchor(anchor: HTMLAnchorElement, root: HTMLElement): void {
    const ObserverCtor = this.doc.defaultView?.MutationObserver ?? MutationObserver
    if (typeof ObserverCtor === 'undefined') return
    this.mutationObserver?.disconnect()
    this.mutationObserver = new ObserverCtor(() => {
      if (!this.state || this.state.anchor !== anchor) return
      if (
        !anchor.isConnected ||
        (anchor.textContent ?? '') !== this.activeText ||
        anchor.getAttribute('href') !== this.activeHref
      ) {
        const focused = this.focusedAnchor === anchor
        this.closeActive()
        if (focused || this.pointerAnchor === anchor) this.suppressedAnchor = anchor
      }
    })
    this.mutationObserver.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['href'],
    })
  }

  private onContentChanged(root: Element): void {
    const state = this.state
    if (state && root.contains(state.anchor)) {
      if (!state.anchor.isConnected) {
        this.closeActive()
        return
      }
      const details = this.activeSurface?.describe(state.anchor)
      if (!details) {
        const anchor = state.anchor
        this.closeActive()
        this.suppressedAnchor = anchor
        return
      }
      if (signature(details) !== this.baseSignature) {
        this.baseSignature = signature(details)
        this.activeText = state.anchor.textContent ?? ''
        this.activeHref = state.anchor.getAttribute('href')
        this.setState({ ...state, details })
      }
    }
    if (this.pending && !this.pending.anchor.isConnected) {
      this.cancelPending()
    }
  }

  private clearShowTimer(): void {
    if (this.showTimer === undefined) return
    clearTimeout(this.showTimer)
    this.showTimer = undefined
  }

  private clearHideTimer(): void {
    if (this.hideTimer === undefined) return
    clearTimeout(this.hideTimer)
    this.hideTimer = undefined
  }

  private clearResolveTimer(): void {
    if (this.resolveTimer === undefined) return
    clearTimeout(this.resolveTimer)
    this.resolveTimer = undefined
  }
}

function signature(details: LinkDetails): string {
  return JSON.stringify([
    details.kind,
    details.title,
    details.location ?? '',
    details.description ?? '',
    details.status?.severity ?? '',
    details.status?.text ?? '',
  ])
}

function elementFromTarget(target: EventTarget | null): Element | null {
  if (!target || typeof target !== 'object') return null
  const node = target as Node
  if (node.nodeType === 1) return node as Element
  return node.parentElement ?? null
}

function isCardTarget(target: EventTarget | null): boolean {
  const element = elementFromTarget(target)
  return element !== null && element.closest(CARD_SELECTOR) !== null
}

function nodeContains(container: Node, node: EventTarget | null): boolean {
  if (!node || typeof node !== 'object') return false
  const candidate = node as Node
  return typeof candidate.nodeType === 'number' && container.contains(candidate)
}

function scrollMovesAnchor(target: EventTarget | null, anchor: Element, doc: Document): boolean {
  if (target === doc || target === doc.documentElement || target === doc.body) return true
  const element = elementFromTarget(target)
  return element !== null && element.contains(anchor)
}
