export interface LinkAnchorRect {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}

export interface LinkCardSize {
  readonly width: number
  readonly height: number
}

export interface LinkCardPosition {
  readonly left: number
  readonly top: number
  readonly placement: 'above' | 'below'
}

function toRect(rect: DOMRect): LinkAnchorRect {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  }
}

/**
 * A wrapped link has one client rect per visual line. Anchor the card to the
 * segment under the pointer, never to the union (which can span half the page).
 */
export function selectLinkAnchorRect(
  anchor: HTMLElement,
  point?: { readonly x: number; readonly y: number },
): LinkAnchorRect {
  const rects = Array.from(anchor.getClientRects())
    .filter((rect) => rect.width > 0 && rect.height > 0)
    .map(toRect)
  const fallback = toRect(anchor.getBoundingClientRect())
  if (rects.length === 0) return fallback
  if (!point) return rects[0] ?? fallback
  const inside = rects.find(
    (rect) =>
      point.x >= rect.left &&
      point.x <= rect.right &&
      point.y >= rect.top &&
      point.y <= rect.bottom,
  )
  if (inside) return inside
  return rects.reduce((best, rect) => (distance(rect, point) < distance(best, point) ? rect : best))
}

function distance(rect: LinkAnchorRect, point: { readonly x: number; readonly y: number }): number {
  const dx =
    point.x < rect.left ? rect.left - point.x : point.x > rect.right ? point.x - rect.right : 0
  const dy =
    point.y < rect.top ? rect.top - point.y : point.y > rect.bottom ? point.y - rect.bottom : 0
  return dx * dx + dy * dy
}

export function placeLinkCard(options: {
  readonly anchor: LinkAnchorRect
  readonly card: LinkCardSize
  readonly viewport: LinkCardSize
  readonly gap?: number
  readonly margin?: number
}): LinkCardPosition {
  const gap = options.gap ?? 8
  const margin = options.margin ?? 8
  const maxLeft = Math.max(margin, options.viewport.width - options.card.width - margin)
  const left = clamp(options.anchor.left, margin, maxLeft)
  const above = options.anchor.top - gap - options.card.height
  const below = options.anchor.bottom + gap
  const fitsAbove = above >= margin
  const placement = fitsAbove ? 'above' : 'below'
  const preferredTop = fitsAbove ? above : below
  const maxTop = Math.max(margin, options.viewport.height - options.card.height - margin)
  return { left, top: clamp(preferredTop, margin, maxTop), placement }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}
