/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Pure fit/zoom math for the image preview. The viewer lays the bitmap out at
 *  its fit size, so `useZoomPan`'s identity transform always means "fit window";
 *  status-bar percentages are derived back to natural pixels here.
 *--------------------------------------------------------------------------------------------*/

export interface ImageSize {
  readonly width: number
  readonly height: number
}

/** Must match the viewport padding in ImageEditor.module.css. */
export const IMAGE_FIT_PADDING = 16

/** Natural-pixel zoom bounds, matching the pre-zoom image preview (10%–3200%). */
export const IMAGE_MIN_ACTUAL_SCALE = 0.1
export const IMAGE_MAX_ACTUAL_SCALE = 32

/**
 * Scale applied by the fit layout. Small images stay at 100% (never upscaled);
 * large images shrink to fit the padded viewport.
 */
export function computeImageFitScale(
  natural: ImageSize,
  viewport: ImageSize,
  padding = IMAGE_FIT_PADDING,
): number {
  if (natural.width <= 0 || natural.height <= 0) return 1
  if (viewport.width <= 0 || viewport.height <= 0) return 1
  const availableWidth = Math.max(1, viewport.width - padding * 2)
  const availableHeight = Math.max(1, viewport.height - padding * 2)
  return Math.min(1, availableWidth / natural.width, availableHeight / natural.height)
}

/**
 * `useZoomPan` limits are relative to the fit layout. Keep them equivalent to
 * the natural-pixel range, while always allowing identity (fit) itself.
 */
export function zoomLimitsForFitScale(fitScale: number): {
  readonly minScale: number
  readonly maxScale: number
} {
  const safe = fitScale > 0 && Number.isFinite(fitScale) ? fitScale : 1
  return {
    minScale: Math.min(1, IMAGE_MIN_ACTUAL_SCALE / safe),
    maxScale: Math.max(1, IMAGE_MAX_ACTUAL_SCALE / safe),
  }
}

/** Natural-pixel zoom percentage for the status bar. */
export function imageZoomPercent(fitScale: number, transformScale: number): number {
  return Math.round(fitScale * transformScale * 100)
}
