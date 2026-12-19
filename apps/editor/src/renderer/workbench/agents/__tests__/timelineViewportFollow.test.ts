/*---------------------------------------------------------------------------------------------
 *  Tests for the viewport-follow gate: only confirmed manual scrolling may move
 *  the selection, and explicit selections stay locked through programmatic scrolls.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import {
  FOLLOW_INTENT_LINGER_MS,
  isEditableScrollTarget,
  isNativeScrollKey,
  isVerticalScrollbarHit,
  isVerticalScrollWheel,
  ViewportFollowGate,
} from '../timelineViewportFollow.js'

describe('viewport follow input classification', () => {
  it('accepts vertical wheel input and rejects zoom / horizontal gestures', () => {
    expect(isVerticalScrollWheel({ ctrlKey: false, deltaX: 0, deltaY: 120 })).toBe(true)
    expect(isVerticalScrollWheel({ ctrlKey: false, deltaX: 4, deltaY: 120 })).toBe(true)
    expect(isVerticalScrollWheel({ ctrlKey: false, deltaX: 120, deltaY: 4 })).toBe(false)
    expect(isVerticalScrollWheel({ ctrlKey: false, deltaX: 0, deltaY: 0 })).toBe(false)
    expect(isVerticalScrollWheel({ ctrlKey: true, deltaX: 0, deltaY: 120 })).toBe(false)
  })

  it('recognizes native scroll keys without chord modifiers', () => {
    const key = (
      value: string,
      mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {},
    ) => ({
      key: value,
      ctrlKey: mods.ctrlKey ?? false,
      metaKey: mods.metaKey ?? false,
      altKey: mods.altKey ?? false,
    })
    for (const value of ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']) {
      expect(isNativeScrollKey(key(value))).toBe(true)
    }
    expect(isNativeScrollKey(key('a'))).toBe(false)
    expect(isNativeScrollKey(key('PageDown', { ctrlKey: true }))).toBe(false)
    expect(isNativeScrollKey(key('Home', { metaKey: true }))).toBe(false)
    expect(isNativeScrollKey(key('ArrowUp', { altKey: true }))).toBe(false)
  })

  it('rejects editable targets as native scroll key sources', () => {
    const matching = { closest: () => ({}) }
    const nonMatching = { closest: () => null }
    expect(isEditableScrollTarget(matching)).toBe(true)
    expect(isEditableScrollTarget(nonMatching)).toBe(false)
    expect(isEditableScrollTarget(null)).toBe(false)
    expect(isEditableScrollTarget({})).toBe(false)
  })

  it('hits the vertical scrollbar strip for both classic and overlay scrollbars', () => {
    const classic = { right: 500, top: 0, clientHeight: 300, clientWidth: 485, offsetWidth: 500 }
    expect(isVerticalScrollbarHit(classic, 490, 100)).toBe(true)
    expect(isVerticalScrollbarHit(classic, 480, 100)).toBe(false)
    expect(isVerticalScrollbarHit(classic, 490, 350)).toBe(false)
    const overlay = { right: 500, top: 0, clientHeight: 300, clientWidth: 500, offsetWidth: 500 }
    expect(isVerticalScrollbarHit(overlay, 490, 100)).toBe(true)
    expect(isVerticalScrollbarHit(overlay, 480, 100)).toBe(false)
  })
})

describe('ViewportFollowGate', () => {
  it('does not follow before any manual scroll input', () => {
    const gate = new ViewportFollowGate()
    expect(gate.scrollAllowed(1000)).toBe(false)
    expect(gate.isFollowAllowed()).toBe(false)
  })

  it('does not unlock on input alone; a watched scroll confirms it', () => {
    const gate = new ViewportFollowGate()
    gate.lock()
    gate.noteManualInput(1000)
    expect(gate.isFollowAllowed()).toBe(false)
    expect(gate.scrollAllowed(1050)).toBe(true)
    expect(gate.isFollowAllowed()).toBe(true)
  })

  it('keeps an explicit selection locked through programmatic scrolls', () => {
    const gate = new ViewportFollowGate()
    gate.noteManualInput(1000)
    expect(gate.scrollAllowed(1010)).toBe(true)
    gate.lock()
    gate.noteProgrammaticScroll()
    expect(gate.scrollAllowed(1020)).toBe(false)
    expect(gate.isFollowAllowed()).toBe(false)
    gate.noteManualInput(1030)
    expect(gate.scrollAllowed(1040)).toBe(true)
  })

  it('lets a programmatic write supersede an unconsumed manual intent', () => {
    const gate = new ViewportFollowGate()
    gate.lock()
    gate.noteManualInput(1000)
    gate.noteProgrammaticScroll()
    expect(gate.scrollAllowed(1010)).toBe(false)
    gate.noteManualInput(1020)
    expect(gate.scrollAllowed(1030)).toBe(true)
  })

  it('expires stale manual intent and extends while scrolling continues', () => {
    const gate = new ViewportFollowGate()
    gate.noteManualInput(1000)
    expect(gate.scrollAllowed(1000 + FOLLOW_INTENT_LINGER_MS + 1)).toBe(false)

    gate.noteManualInput(2000)
    expect(gate.scrollAllowed(2180)).toBe(true)
    expect(gate.scrollAllowed(2400)).toBe(true)
    expect(gate.scrollAllowed(2600)).toBe(true)
    expect(gate.scrollAllowed(2600 + FOLLOW_INTENT_LINGER_MS + 1)).toBe(false)
  })

  it('tracks a scrollbar drag beyond the linger window until release', () => {
    const gate = new ViewportFollowGate()
    gate.notePointerDragStart(1000)
    expect(gate.isDragging()).toBe(true)
    expect(gate.scrollAllowed(5000)).toBe(true)
    gate.notePointerDragEnd(5000)
    expect(gate.isDragging()).toBe(false)
    expect(gate.scrollAllowed(5100)).toBe(true)
    expect(gate.scrollAllowed(6000)).toBe(false)
  })

  it('re-arms an active drag when the pointer keeps moving', () => {
    const gate = new ViewportFollowGate()
    gate.notePointerDragStart(1000)
    gate.noteProgrammaticScroll()
    expect(gate.scrollAllowed(1100)).toBe(false)
    gate.notePointerDragMove(1200)
    expect(gate.scrollAllowed(1210)).toBe(true)
  })

  it('unlocks on an explicit user scroll command and clears gestures', () => {
    const gate = new ViewportFollowGate()
    gate.lock()
    expect(gate.noteUserScrollCommand(1000)).toBe(true)
    expect(gate.isFollowAllowed()).toBe(true)
    expect(gate.scrollAllowed(1010)).toBe(true)

    gate.clearGesture()
    expect(gate.scrollAllowed(1020)).toBe(false)
    expect(gate.isFollowAllowed()).toBe(false)
  })
})
