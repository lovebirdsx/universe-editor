import type { LinkDetailsSurface } from './types.js'

const surfaces = new WeakMap<Element, LinkDetailsSurface>()
const invalidationListeners = new Set<(root: Element) => void>()

export function registerLinkDetailsSurface(
  root: HTMLElement,
  surface: LinkDetailsSurface,
): () => void {
  surfaces.set(root, surface)
  return () => {
    if (surfaces.get(root) !== surface) return
    surfaces.delete(root)
    notifyLinkDetailsContentChanged(root)
  }
}

export function findLinkDetailsSurface(anchor: Element): LinkDetailsSurface | undefined {
  let current: Element | null = anchor
  while (current !== null) {
    const surface = surfaces.get(current)
    if (surface) return surface
    current = current.parentElement
  }
  return undefined
}

export function notifyLinkDetailsContentChanged(root: Element): void {
  for (const listener of invalidationListeners) listener(root)
}

export function onLinkDetailsContentChanged(listener: (root: Element) => void): () => void {
  invalidationListeners.add(listener)
  return () => invalidationListeners.delete(listener)
}
