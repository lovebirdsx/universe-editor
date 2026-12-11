import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  createWebAnimationsPulseAnimator,
  FocusPulseController,
  FOCUS_PULSE_DEDUPE_MS,
  FOCUS_PULSE_DURATION_MS,
  FOCUS_PULSE_PEAK_OPACITY,
  resolveFocusZone,
  type FocusPulseAnimationHandle,
} from '../focusPulse.js'

interface PulseCall {
  readonly overlay: HTMLElement
  readonly cancel: Mock
}

interface TestController {
  readonly controller: FocusPulseController
  readonly animator: Mock
  readonly calls: PulseCall[]
  advance(ms: number): void
}

const controllers: FocusPulseController[] = []

function makeController(options?: { enabled?: boolean; reduced?: boolean }): TestController {
  const calls: PulseCall[] = []
  let now = 1000
  const animator = vi.fn((overlay: HTMLElement): FocusPulseAnimationHandle => {
    const cancel = vi.fn()
    calls.push({ overlay, cancel })
    return { cancel }
  })
  const controller = new FocusPulseController({
    animator,
    isEnabled: () => options?.enabled ?? true,
    prefersReducedMotion: () => options?.reduced ?? false,
    now: () => now,
  })
  controllers.push(controller)
  return {
    controller,
    animator,
    calls,
    advance: (ms: number) => {
      now += ms
    },
  }
}

interface TestZone {
  readonly zone: HTMLElement
  readonly child: HTMLElement
  readonly overlay: HTMLElement
}

function createZone(kind: string, doc: Document = document): TestZone {
  const zone = doc.createElement('div')
  zone.setAttribute('data-focus-zone', kind)
  const child = doc.createElement('button')
  const overlay = doc.createElement('div')
  overlay.setAttribute('data-focus-pulse', 'true')
  zone.append(child, overlay)
  doc.body.append(zone)
  return { zone, child, overlay }
}

/** happy-dom's focus()/blur() is enough for the controller, but an own property
 *  keeps activeElement deterministic for detached auxiliary documents. */
function setActiveElement(doc: Document, element: Element): void {
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => element })
}

describe('resolveFocusZone', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('resolves the nearest editor group and view body', () => {
    const editor = createZone('editor-group')
    const view = createZone('view')

    expect(resolveFocusZone(editor.child)).toBe(editor.zone)
    expect(resolveFocusZone(view.child)).toBe(view.zone)
    expect(resolveFocusZone(document.body)).toBeNull()
    expect(resolveFocusZone(null)).toBeNull()
    expect(resolveFocusZone({})).toBeNull()
  })

  it('promotes a view body inside a stacked view pane to the pane', () => {
    const pane = createZone('view-pane')
    const view = document.createElement('div')
    view.setAttribute('data-focus-zone', 'view')
    const child = document.createElement('button')
    view.append(child)
    pane.zone.append(view)

    expect(resolveFocusZone(child)).toBe(pane.zone)
    expect(resolveFocusZone(view)).toBe(pane.zone)
  })

  it('handles elements from an auxiliary document realm', () => {
    const other = document.implementation.createHTMLDocument('other')
    const zone = other.createElement('div')
    zone.setAttribute('data-focus-zone', 'view')
    const child = other.createElement('button')
    zone.append(child)
    other.body.append(zone)

    expect(resolveFocusZone(child)).toBe(zone)
  })
})

describe('FocusPulseController focus tracking', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    while (controllers.length > 0) controllers.pop()?.dispose()
    Reflect.deleteProperty(document, 'activeElement')
    vi.clearAllTimers()
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('pulses once per zone entry and not on moves inside the same zone', () => {
    const { controller, animator, calls } = makeController()
    const first = createZone('view')
    const second = createZone('view')
    const sibling = document.createElement('button')
    first.zone.append(sibling)

    controller.handleFocusIn(document, first.child)
    expect(animator).toHaveBeenCalledTimes(1)
    expect(calls[0]?.overlay).toBe(first.overlay)

    controller.handleFocusIn(document, sibling)
    expect(animator).toHaveBeenCalledTimes(1)

    controller.handleFocusIn(document, second.child)
    expect(animator).toHaveBeenCalledTimes(2)
    expect(calls[1]?.overlay).toBe(second.overlay)
  })

  it('replays after focus leaves the zone and comes back', () => {
    const { controller, animator } = makeController()
    const { child } = createZone('view')

    controller.handleFocusIn(document, child)
    expect(animator).toHaveBeenCalledTimes(1)

    setActiveElement(document, document.body)
    controller.handleFocusOut(document)
    vi.runOnlyPendingTimers()

    controller.handleFocusIn(document, child)
    expect(animator).toHaveBeenCalledTimes(2)
  })

  it('pulses the focused zone when the window regains focus, with a short cooldown', () => {
    const test = makeController()
    const { child } = createZone('view')
    setActiveElement(document, child)

    test.controller.handleWindowFocus(document)
    vi.runOnlyPendingTimers()
    expect(test.animator).toHaveBeenCalledTimes(1)

    test.controller.handleWindowFocus(document)
    vi.runOnlyPendingTimers()
    expect(test.animator).toHaveBeenCalledTimes(1)

    test.advance(FOCUS_PULSE_DEDUPE_MS + 1)
    test.controller.handleWindowFocus(document)
    vi.runOnlyPendingTimers()
    expect(test.animator).toHaveBeenCalledTimes(2)
  })

  it('seeds focus that predates the controller without double-pulsing', () => {
    const test = makeController()
    const { child } = createZone('view')
    setActiveElement(document, child)

    test.controller.scheduleSeed(document)
    vi.runOnlyPendingTimers()
    expect(test.animator).toHaveBeenCalledTimes(1)

    test.controller.handleFocusIn(document, child)
    expect(test.animator).toHaveBeenCalledTimes(1)
  })

  it('does not seed when focus is outside every zone', () => {
    const test = makeController()
    const { child } = createZone('view')
    setActiveElement(document, document.body)

    test.controller.scheduleSeed(document)
    vi.runOnlyPendingTimers()
    expect(test.animator).not.toHaveBeenCalled()

    test.controller.handleFocusIn(document, child)
    expect(test.animator).toHaveBeenCalledTimes(1)
  })

  it('keeps last-zone state per document', () => {
    const test = makeController()
    const mainZone = createZone('view')
    const aux = document.implementation.createHTMLDocument('aux')
    const auxZone = createZone('view', aux)
    setActiveElement(document, mainZone.child)
    setActiveElement(aux, auxZone.child)

    test.controller.scheduleSeed(document)
    vi.runOnlyPendingTimers()
    test.controller.scheduleSeed(aux)
    vi.runOnlyPendingTimers()
    expect(test.animator).toHaveBeenCalledTimes(2)

    test.controller.scheduleSeed(document)
    vi.runOnlyPendingTimers()
    expect(test.animator).toHaveBeenCalledTimes(2)
  })

  it('honors the setting toggle and reduced motion', () => {
    const disabled = makeController({ enabled: false })
    const disabledZone = createZone('view')
    disabled.controller.handleFocusIn(document, disabledZone.child)
    expect(disabled.animator).not.toHaveBeenCalled()

    const reduced = makeController({ reduced: true })
    const reducedZone = createZone('view')
    reduced.controller.handleFocusIn(document, reducedZone.child)
    expect(reduced.animator).not.toHaveBeenCalled()
  })

  it('cancels the previous pulse when another zone takes focus', () => {
    const test = makeController()
    const first = createZone('view')
    const second = createZone('view')

    test.controller.handleFocusIn(document, first.child)
    test.controller.handleFocusIn(document, second.child)

    expect(test.calls).toHaveLength(2)
    expect(test.calls[0]?.cancel).toHaveBeenCalledTimes(1)
  })

  it('cancels animations and ignores events after dispose', () => {
    const test = makeController()
    const { child } = createZone('view')

    test.controller.handleFocusIn(document, child)
    test.controller.dispose()
    expect(test.calls[0]?.cancel).toHaveBeenCalledTimes(1)

    test.controller.handleFocusIn(document, child)
    expect(test.animator).toHaveBeenCalledTimes(1)

    setActiveElement(document, child)
    test.controller.scheduleSeed(document)
    vi.runOnlyPendingTimers()
    expect(test.animator).toHaveBeenCalledTimes(1)
  })
})

describe('createWebAnimationsPulseAnimator', () => {
  it('fades from 0 to the configured peak and back over the configured duration', () => {
    const animation = { cancel: vi.fn() }
    const animate = vi.fn(() => animation)
    const overlay = { animate } as unknown as HTMLElement

    const handle = createWebAnimationsPulseAnimator()(overlay)
    expect(handle).toBeDefined()

    const [keyframes, options] = animate.mock.calls[0] as unknown as [
      Array<{ opacity: number; offset?: number }>,
      { duration: number; easing: string; fill: string },
    ]
    expect(keyframes).toEqual([
      { opacity: 0 },
      { opacity: FOCUS_PULSE_PEAK_OPACITY, offset: 0.1 },
      { opacity: FOCUS_PULSE_PEAK_OPACITY, offset: 0.38 },
      { opacity: 0 },
    ])
    expect(options).toMatchObject({
      duration: FOCUS_PULSE_DURATION_MS,
      easing: 'ease-out',
      fill: 'none',
    })

    handle?.cancel()
    expect(animation.cancel).toHaveBeenCalledTimes(1)
  })

  it('returns undefined when Web Animations is unavailable', () => {
    expect(createWebAnimationsPulseAnimator()({} as HTMLElement)).toBeUndefined()
  })
})
