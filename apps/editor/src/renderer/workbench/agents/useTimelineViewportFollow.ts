/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Wires ViewportFollowGate to the timeline scroll container: listens for manual
 *  scroll input, schedules one rAF at a time, and reports the top-level card at
 *  the top of the viewport.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useRef } from 'react'
import {
  cancelOwnerFrame,
  getOwnerWindow,
  requestOwnerFrame,
  type OwnerFrame,
} from '@universe-editor/workbench-ui'
import { firstVisibleTimelineKey } from './subagentNavigation.js'
import {
  isEditableScrollTarget,
  isNativeScrollKey,
  isVerticalScrollbarHit,
  isVerticalScrollWheel,
  ViewportFollowGate,
} from './timelineViewportFollow.js'

export interface TimelineViewportFollowOptions {
  readonly enabled: boolean
  readonly paused: boolean
  readonly containerRef: { readonly current: HTMLElement | null }
  readonly onFollow: (key: string) => void
}

export interface TimelineViewportFollow {
  /** Explicit selection: lock until the next confirmed manual scroll. */
  lock(): void
  /** Before a programmatic scroll write (auto-follow, restore, jump, …). */
  noteProgrammaticScroll(): void
  /** A user scroll command (j/k, PageUp/Down actions) moved the viewport. */
  noteUserScrollCommand(): void
  /** Forwarded from the container's scroll handler. */
  handleScroll(): void
}

function nowMs(): number {
  return typeof performance === 'undefined' ? Date.now() : performance.now()
}

export function useTimelineViewportFollow(
  options: TimelineViewportFollowOptions,
): TimelineViewportFollow {
  const optionsRef = useRef(options)
  optionsRef.current = options
  const gateRef = useRef<ViewportFollowGate | null>(null)
  if (gateRef.current === null) gateRef.current = new ViewportFollowGate()
  const frameRef = useRef<OwnerFrame | undefined>(undefined)

  const cancelFrame = useCallback(() => {
    if (frameRef.current !== undefined) {
      cancelOwnerFrame(frameRef.current)
      frameRef.current = undefined
    }
  }, [])

  const schedule = useCallback(() => {
    const current = optionsRef.current
    if (!current.enabled || current.paused) return
    const container = current.containerRef.current
    if (!container || frameRef.current !== undefined) return
    frameRef.current = requestOwnerFrame(container, () => {
      frameRef.current = undefined
      const opts = optionsRef.current
      if (!opts.enabled || opts.paused) return
      if (!gateRef.current?.isFollowAllowed()) return
      const el = opts.containerRef.current
      if (!el) return
      const key = firstVisibleTimelineKey(el)
      if (key !== undefined) opts.onFollow(key)
    })
  }, [])

  useEffect(() => {
    const container = optionsRef.current.containerRef.current
    if (!container) return
    const gate = gateRef.current
    if (!gate) return
    const win = getOwnerWindow(container)
    const canTrackInput = (): boolean => {
      const opts = optionsRef.current
      return opts.enabled && !opts.paused
    }
    const onWheel = (event: WheelEvent): void => {
      if (!canTrackInput() || !isVerticalScrollWheel(event)) return
      gate.noteManualInput(nowMs())
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!canTrackInput() || !isNativeScrollKey(event)) return
      if (isEditableScrollTarget(event.target)) return
      gate.noteManualInput(nowMs())
    }
    const onTouch = (): void => {
      if (!canTrackInput()) return
      gate.noteManualInput(nowMs())
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (!canTrackInput() || event.button !== 0 || event.pointerType === 'touch') return
      const rect = container.getBoundingClientRect()
      if (
        !isVerticalScrollbarHit(
          {
            right: rect.right,
            top: rect.top,
            clientHeight: container.clientHeight,
            clientWidth: container.clientWidth,
            offsetWidth: container.offsetWidth,
          },
          event.clientX,
          event.clientY,
        )
      ) {
        return
      }
      gate.notePointerDragStart(nowMs())
    }
    const onPointerMove = (): void => {
      if (!gate.isDragging()) return
      gate.notePointerDragMove(nowMs())
    }
    const onPointerUp = (): void => {
      if (!gate.isDragging()) return
      gate.notePointerDragEnd(nowMs())
    }
    container.addEventListener('wheel', onWheel, { passive: true })
    container.addEventListener('keydown', onKeyDown)
    container.addEventListener('touchstart', onTouch, { passive: true })
    container.addEventListener('touchmove', onTouch, { passive: true })
    win?.addEventListener('pointerdown', onPointerDown, true)
    win?.addEventListener('pointermove', onPointerMove, true)
    win?.addEventListener('pointerup', onPointerUp, true)
    win?.addEventListener('pointercancel', onPointerUp, true)
    return () => {
      container.removeEventListener('wheel', onWheel)
      container.removeEventListener('keydown', onKeyDown)
      container.removeEventListener('touchstart', onTouch)
      container.removeEventListener('touchmove', onTouch)
      win?.removeEventListener('pointerdown', onPointerDown, true)
      win?.removeEventListener('pointermove', onPointerMove, true)
      win?.removeEventListener('pointerup', onPointerUp, true)
      win?.removeEventListener('pointercancel', onPointerUp, true)
      cancelFrame()
    }
  }, [cancelFrame])

  useEffect(() => {
    if (!options.enabled || options.paused) {
      gateRef.current?.clearGesture()
      cancelFrame()
    }
  }, [options.enabled, options.paused, cancelFrame])

  const lock = useCallback(() => {
    gateRef.current?.lock()
    cancelFrame()
  }, [cancelFrame])

  const noteProgrammaticScroll = useCallback(() => {
    gateRef.current?.noteProgrammaticScroll()
    cancelFrame()
  }, [cancelFrame])

  const noteUserScrollCommand = useCallback(() => {
    if (!gateRef.current?.noteUserScrollCommand(nowMs())) return
    schedule()
  }, [schedule])

  const handleScroll = useCallback(() => {
    const current = optionsRef.current
    if (!current.enabled || current.paused) return
    if (!gateRef.current?.scrollAllowed(nowMs())) return
    schedule()
  }, [schedule])

  const handleRef = useRef<TimelineViewportFollow | null>(null)
  if (handleRef.current === null) {
    handleRef.current = {
      lock,
      noteProgrammaticScroll,
      noteUserScrollCommand,
      handleScroll,
    }
  }
  return handleRef.current
}
