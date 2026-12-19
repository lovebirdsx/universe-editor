/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Viewport-follow gate — decides whether a scroll event may move the selected
 *  timeline card. Pure logic (no React/DOM): callers feed manual input, scroll
 *  commands and programmatic writes, and the gate compares their source sequence
 *  so programmatic scrolls never steal an explicit selection.
 *--------------------------------------------------------------------------------------------*/

export const FOLLOW_INTENT_LINGER_MS = 250

export interface WheelLike {
  readonly ctrlKey: boolean
  readonly deltaX: number
  readonly deltaY: number
}

export function isVerticalScrollWheel(event: WheelLike): boolean {
  if (event.ctrlKey) return false
  if (event.deltaY === 0) return false
  return Math.abs(event.deltaY) >= Math.abs(event.deltaX)
}

export interface ScrollKeyLike {
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
}

const NATIVE_SCROLL_KEYS = new Set([
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'ArrowUp',
  'ArrowDown',
  ' ',
])

export function isNativeScrollKey(event: ScrollKeyLike): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false
  return NATIVE_SCROLL_KEYS.has(event.key)
}

const EDITABLE_TARGET_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="textbox"], .monaco-editor'

export function isEditableScrollTarget(target: unknown): boolean {
  if (target === null || typeof target !== 'object') return false
  const closest = (target as { closest?: unknown }).closest
  if (typeof closest !== 'function') return false
  return (closest as (selector: string) => unknown).call(target, EDITABLE_TARGET_SELECTOR) !== null
}

export interface ScrollbarHitBox {
  readonly right: number
  readonly top: number
  readonly clientHeight: number
  readonly clientWidth: number
  readonly offsetWidth: number
}

const OVERLAY_SCROLLBAR_HIT_PX = 12

export function isVerticalScrollbarHit(
  box: ScrollbarHitBox,
  clientX: number,
  clientY: number,
): boolean {
  if (clientY < box.top || clientY > box.top + box.clientHeight) return false
  const scrollbarWidth = box.offsetWidth - box.clientWidth
  const hitWidth = scrollbarWidth > 0 ? scrollbarWidth : OVERLAY_SCROLLBAR_HIT_PX
  return clientX >= box.right - hitWidth && clientX <= box.right
}

export class ViewportFollowGate {
  private locked = false
  private sequence = 0
  private manualSeq = 0
  private programmaticSeq = 0
  private dragActive = false
  private intentUntil = 0

  noteManualInput(now: number): void {
    this.manualSeq = ++this.sequence
    this.intentUntil = now + FOLLOW_INTENT_LINGER_MS
  }

  notePointerDragStart(now: number): void {
    this.dragActive = true
    this.manualSeq = ++this.sequence
    this.intentUntil = now + FOLLOW_INTENT_LINGER_MS
  }

  notePointerDragMove(now: number): void {
    if (!this.dragActive) return
    this.manualSeq = ++this.sequence
    this.intentUntil = now + FOLLOW_INTENT_LINGER_MS
  }

  notePointerDragEnd(now: number): void {
    if (!this.dragActive) return
    this.dragActive = false
    this.intentUntil = now + FOLLOW_INTENT_LINGER_MS
  }

  isDragging(): boolean {
    return this.dragActive
  }

  noteProgrammaticScroll(): void {
    this.programmaticSeq = ++this.sequence
  }

  lock(): void {
    this.locked = true
    this.dragActive = false
    this.intentUntil = 0
    this.programmaticSeq = ++this.sequence
  }

  clearGesture(): void {
    this.dragActive = false
    this.intentUntil = 0
    this.programmaticSeq = ++this.sequence
  }

  noteUserScrollCommand(now: number): boolean {
    this.manualSeq = ++this.sequence
    this.intentUntil = now + FOLLOW_INTENT_LINGER_MS
    this.locked = false
    return this.isFollowAllowed()
  }

  scrollAllowed(now: number): boolean {
    if (this.manualSeq <= this.programmaticSeq) return false
    if (!this.dragActive && now > this.intentUntil) return false
    this.locked = false
    this.intentUntil = now + FOLLOW_INTENT_LINGER_MS
    return true
  }

  isFollowAllowed(): boolean {
    return !this.locked && this.manualSeq > this.programmaticSeq
  }
}
