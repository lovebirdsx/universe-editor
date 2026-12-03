export interface ViewportSize {
  readonly width: number
  readonly height: number
}

/** Phone zoom floors/ceilings for the full-screen Mermaid viewer. */
export const MIN_PREVIEW_MAX_SCALE = 4
export const MAX_PREVIEW_SCALE_CAP = 24
const TARGET_CSS_PX_PER_SVG_UNIT = 2

/**
 * The phone fits the whole diagram into a small viewport, so a fixed zoom
 * ceiling can still leave wide diagrams unreadable. Scale the ceiling with the
 * diagram's intrinsic size: allow up to {@link TARGET_CSS_PX_PER_SVG_UNIT} CSS
 * pixels per SVG unit, never below the image viewer's 4x and capped to keep
 * pinch gestures manageable.
 */
export function computeMermaidMaxScale(svg: string, viewport: ViewportSize): number {
  const intrinsic = intrinsicSize(svg)
  if (intrinsic === undefined) return MIN_PREVIEW_MAX_SCALE
  const fit = Math.min(viewport.width / intrinsic.width, viewport.height / intrinsic.height)
  if (!Number.isFinite(fit) || fit <= 0) return MIN_PREVIEW_MAX_SCALE
  const needed = TARGET_CSS_PX_PER_SVG_UNIT / fit
  return Math.min(MAX_PREVIEW_SCALE_CAP, Math.max(MIN_PREVIEW_MAX_SCALE, needed))
}

function intrinsicSize(
  svg: string,
): { readonly width: number; readonly height: number } | undefined {
  const viewBox = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(svg)
  if (viewBox?.[1] !== undefined) {
    const parts = viewBox[1]
      .trim()
      .split(/[\s,]+/)
      .map(Number)
    const width = parts[2]
    const height = parts[3]
    if (width !== undefined && height !== undefined && width > 0 && height > 0) {
      return { width, height }
    }
  }
  const width = dimensionAttribute(svg, 'width')
  const height = dimensionAttribute(svg, 'height')
  if (width !== undefined && height !== undefined) return { width, height }
  return undefined
}

function dimensionAttribute(svg: string, name: 'width' | 'height'): number | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']\\s*([\\d.]+)(?:px)?\\s*["']`, 'i').exec(svg)
  if (match?.[1] === undefined) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) && value > 0 ? value : undefined
}
