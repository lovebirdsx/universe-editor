/*---------------------------------------------------------------------------------------------
 *  Focus pulse — transient "this surface just got focus" feedback.
 *
 *  Containers opt in with `data-focus-zone` and render a static
 *  `[data-focus-pulse]` child (FocusPulseOverlay). The controller decides when
 *  focus enters a zone (per-document focusin/focusout + per-window focus) and
 *  plays the overlay animation through an injected animator, which keeps the
 *  state machine testable without Web Animations support.
 *
 *  This module stays free of React/DI. The contribution owns listeners and
 *  injects the real animator; the DOM is only read/written through the overlay.
 *--------------------------------------------------------------------------------------------*/

export const FOCUS_PULSE_DURATION_MS = 350
export const FOCUS_PULSE_PEAK_OPACITY = 0.85
export const FOCUS_PULSE_DEDUPE_MS = 250

const FOCUS_ZONE_ATTRIBUTE = 'data-focus-zone'
const FOCUS_PULSE_ATTRIBUTE = 'data-focus-pulse'
const VIEW_ZONE = 'view'
const VIEW_PANE_ZONE = 'view-pane'

export interface FocusPulseAnimationHandle {
  cancel(): void
}

export type FocusPulseAnimator = (overlay: HTMLElement) => FocusPulseAnimationHandle | undefined

export interface FocusPulseControllerOptions {
  readonly animator: FocusPulseAnimator
  /** Settings toggle; read on every pulse so a live change applies immediately. */
  isEnabled(): boolean
  /** Per-document because auxiliary windows have their own `matchMedia`. */
  prefersReducedMotion(doc: Document): boolean
  now?(): number
}

/**
 * The nearest focus zone for a focus target. A view body inside a stacked view
 * pane is promoted to the pane so the animation frames the header too.
 */
export function resolveFocusZone(target: unknown): HTMLElement | null {
  if (!isElementLike(target)) return null
  const zone = target.closest<HTMLElement>(`[${FOCUS_ZONE_ATTRIBUTE}]`)
  if (zone === null) return null
  if (zone.getAttribute(FOCUS_ZONE_ATTRIBUTE) === VIEW_ZONE) {
    const pane = zone.closest<HTMLElement>(`[${FOCUS_ZONE_ATTRIBUTE}="${VIEW_PANE_ZONE}"]`)
    if (pane !== null) return pane
  }
  return zone
}

export function prefersReducedMotion(doc: Document): boolean {
  try {
    return doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
  } catch {
    return false
  }
}

/** The WAAPI animator used in the workbench; returns undefined where unsupported. */
export function createWebAnimationsPulseAnimator(): FocusPulseAnimator {
  return (overlay) => {
    if (typeof overlay.animate !== 'function') return undefined
    const animation = overlay.animate(
      [
        { opacity: 0 },
        { opacity: FOCUS_PULSE_PEAK_OPACITY, offset: 0.1 },
        { opacity: FOCUS_PULSE_PEAK_OPACITY, offset: 0.38 },
        { opacity: 0 },
      ],
      {
        duration: FOCUS_PULSE_DURATION_MS,
        easing: 'ease-out',
        fill: 'none',
      },
    )
    return { cancel: () => animation.cancel() }
  }
}

export class FocusPulseController {
  private readonly _lastZone = new Map<Document, HTMLElement | null>()
  private readonly _focusOutTimers = new Map<Document, ReturnType<typeof setTimeout>>()
  private readonly _seedTimers = new Map<Document, ReturnType<typeof setTimeout>>()
  private readonly _windowFocusTimers = new Map<Document, ReturnType<typeof setTimeout>>()
  private readonly _activeAnimations = new Set<FocusPulseAnimationHandle>()
  private _lastPulseZone: HTMLElement | null = null
  private _lastPulseAt = Number.NEGATIVE_INFINITY
  private _disposed = false

  constructor(private readonly _options: FocusPulseControllerOptions) {}

  /**
   * focusin is synchronous so a pulse starts in the same task as the click or
   * keybinding that moved focus. Moving inside the same zone does not replay.
   */
  handleFocusIn(doc: Document, target: unknown): void {
    if (this._disposed) return
    const zone = resolveFocusZone(target)
    const previous = this._lastZone.get(doc)
    this._lastZone.set(doc, zone)
    if (zone !== null && zone !== previous) this.pulse(zone)
  }

  /**
   * focusout only calibrates the last zone after the focus pair settles: landing
   * on nothing focusable (body) must clear it so coming back replays.
   */
  handleFocusOut(doc: Document): void {
    if (this._disposed || this._focusOutTimers.has(doc)) return
    const timer = setTimeout(() => {
      this._focusOutTimers.delete(doc)
      if (this._disposed) return
      this._lastZone.set(doc, resolveFocusZone(doc.activeElement))
    }, 0)
    this._focusOutTimers.set(doc, timer)
  }

  /**
   * Window focus covers app-level reactivation and auxiliary-window switches,
   * where the document's activeElement never changes and no focusin fires.
   */
  handleWindowFocus(doc: Document): void {
    if (this._disposed || this._windowFocusTimers.has(doc)) return
    const timer = setTimeout(() => {
      this._windowFocusTimers.delete(doc)
      if (this._disposed) return
      const zone = resolveFocusZone(doc.activeElement)
      this._lastZone.set(doc, zone)
      if (zone !== null) this.pulse(zone, true)
    }, 0)
    this._windowFocusTimers.set(doc, timer)
  }

  /**
   * Startup fallback: focus restoration may run before this controller attaches.
   * The timer lets the restored focus settle; an already-recorded zone wins.
   */
  scheduleSeed(doc: Document): void {
    if (this._disposed || this._lastZone.has(doc) || this._seedTimers.has(doc)) return
    const timer = setTimeout(() => {
      this._seedTimers.delete(doc)
      if (this._disposed || this._lastZone.has(doc)) return
      const zone = resolveFocusZone(doc.activeElement)
      if (zone !== null) {
        this._lastZone.set(doc, zone)
        this.pulse(zone)
      }
    }, 0)
    this._seedTimers.set(doc, timer)
  }

  forgetDocument(doc: Document): void {
    this._lastZone.delete(doc)
    clearTimer(this._focusOutTimers, doc)
    clearTimer(this._seedTimers, doc)
    clearTimer(this._windowFocusTimers, doc)
  }

  /**
   * `dedupe` is only for window-focus pulses: clicking into a background window
   * fires focusin and window focus back to back, and the focusin pulse already
   * covers it. A focusout/focusin round trip must always replay.
   */
  pulse(zone: HTMLElement, dedupe = false): void {
    if (this._disposed || !this._options.isEnabled()) return
    const doc = zone.ownerDocument
    if (this._options.prefersReducedMotion(doc)) return

    const now = this._options.now?.() ?? Date.now()
    if (dedupe && zone === this._lastPulseZone && now - this._lastPulseAt < FOCUS_PULSE_DEDUPE_MS) {
      return
    }

    const overlay = findPulseOverlay(zone)
    if (overlay === null) return

    this._cancelAnimations()
    let handle: FocusPulseAnimationHandle | undefined
    try {
      handle = this._options.animator(overlay)
    } catch {
      handle = undefined
    }
    if (handle === undefined) return

    this._activeAnimations.add(handle)
    this._lastPulseZone = zone
    this._lastPulseAt = now
  }

  dispose(): void {
    if (this._disposed) return
    this._disposed = true
    for (const timer of this._focusOutTimers.values()) clearTimeout(timer)
    for (const timer of this._seedTimers.values()) clearTimeout(timer)
    for (const timer of this._windowFocusTimers.values()) clearTimeout(timer)
    this._focusOutTimers.clear()
    this._seedTimers.clear()
    this._windowFocusTimers.clear()
    this._lastZone.clear()
    this._cancelAnimations()
  }

  private _cancelAnimations(): void {
    for (const handle of this._activeAnimations) {
      try {
        handle.cancel()
      } catch {
        // A torn-down overlay must not break the next pulse.
      }
    }
    this._activeAnimations.clear()
  }
}

function findPulseOverlay(zone: HTMLElement): HTMLElement | null {
  for (const child of Array.from(zone.children)) {
    if (child.hasAttribute(FOCUS_PULSE_ATTRIBUTE)) return child as HTMLElement
  }
  return null
}

function clearTimer(map: Map<Document, ReturnType<typeof setTimeout>>, doc: Document): void {
  const timer = map.get(doc)
  if (timer === undefined) return
  clearTimeout(timer)
  map.delete(doc)
}

function isElementLike(value: unknown): value is HTMLElement {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { nodeType?: unknown; closest?: unknown }
  return candidate.nodeType === 1 && typeof candidate.closest === 'function'
}
