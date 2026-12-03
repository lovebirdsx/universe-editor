/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Pure zoom/pan math shared by the image preview and Mermaid diagrams. The
 *  transform is applied with `transform-origin: 50% 50%`, so `anchoredZoom`
 *  keeps the content point under the cursor fixed while the scale changes.
 *--------------------------------------------------------------------------------------------*/

export interface ZoomTransform {
  readonly scale: number
  readonly x: number
  readonly y: number
}

export const IDENTITY_ZOOM: ZoomTransform = Object.freeze({ scale: 1, x: 0, y: 0 })
export const DEFAULT_MIN_ZOOM = 0.2
export const DEFAULT_MAX_ZOOM = 8
export const DEFAULT_WHEEL_ZOOM_SENSITIVITY = 0.0015
export const ZOOM_IN_FACTOR = 1.25
export const ZOOM_OUT_FACTOR = 0.8

export function clampZoom(scale: number, min: number, max: number): number {
  return scale < min ? min : scale > max ? max : scale
}

export function isIdentityZoom(t: ZoomTransform): boolean {
  return t.scale === 1 && t.x === 0 && t.y === 0
}

/**
 * @param qx/qy Cursor offset from the centre of the already-transformed content
 *              box (the element's getBoundingClientRect centre).
 */
export function anchoredZoom(
  prev: ZoomTransform,
  nextScale: number,
  qx: number,
  qy: number,
): ZoomTransform {
  if (nextScale === prev.scale) return prev
  const ratio = nextScale / prev.scale
  return {
    scale: nextScale,
    x: prev.x + qx * (1 - ratio),
    y: prev.y + qy * (1 - ratio),
  }
}
