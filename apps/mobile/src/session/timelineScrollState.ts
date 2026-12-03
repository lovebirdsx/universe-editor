/**
 * Per-session timeline scroll snapshot for the mobile session page.
 *
 * sessionStorage is deliberate: the position only has to survive in-app
 * navigation (leaving the page and coming back) and a page reload, which is the
 * same lifetime the prompt-draft store uses. A killed PWA starting fresh is an
 * accepted trade-off — the snapshot is a convenience, never durable state.
 */

import { isSessionDisplayPreference, type SessionDisplayPreference } from './sessionDisplay.js'

const PREFIX = 'universe.mobile.timelineScroll.v1:'
/** sessionStorage is small; only the sessions someone actually reads need a row. */
const MAX_ENTRIES = 30

export interface StoredTimelineScroll {
  /** Pixels from the top. Ignored when `atBottom` is true (the view re-pins). */
  readonly scrollTop: number
  /** The user was following the newest message; a reopen should keep following. */
  readonly atBottom: boolean
  /**
   * How many tail items the "load earlier" pagination window covered. Reopening
   * re-derives the window from this plus however many items arrived meanwhile,
   * so a message that was on screen stays rendered.
   */
  readonly visibleCount: number
  /** `displayTimeline.length` at capture time — the other half of the window delta. */
  readonly displayLength: number
  readonly displayMode: SessionDisplayPreference
  readonly updatedAt: number
}

export function timelineScrollKey(sessionKey: string): string {
  return `${PREFIX}${sessionKey}`
}

export function readTimelineScroll(sessionKey: string): StoredTimelineScroll | undefined {
  try {
    const raw = globalThis.sessionStorage?.getItem(timelineScrollKey(sessionKey))
    if (raw === null || raw === undefined) return undefined
    return parseTimelineScroll(raw)
  } catch {
    return undefined
  }
}

export function writeTimelineScroll(sessionKey: string, snapshot: StoredTimelineScroll): void {
  try {
    const storage = globalThis.sessionStorage
    if (storage === null || storage === undefined) return
    storage.setItem(timelineScrollKey(sessionKey), JSON.stringify(snapshot))
    pruneTimelineScroll(storage)
  } catch {
    // Storage can be unavailable (private mode); the position restore is a convenience only.
  }
}

export function clearTimelineScroll(sessionKey: string): void {
  try {
    globalThis.sessionStorage?.removeItem(timelineScrollKey(sessionKey))
  } catch {
    // ignore
  }
}

function parseTimelineScroll(raw: string): StoredTimelineScroll | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const o = parsed as Record<string, unknown>
  if (typeof o.scrollTop !== 'number' || !Number.isFinite(o.scrollTop) || o.scrollTop < 0) {
    return undefined
  }
  if (typeof o.atBottom !== 'boolean') return undefined
  if (
    typeof o.visibleCount !== 'number' ||
    !Number.isInteger(o.visibleCount) ||
    o.visibleCount < 0
  ) {
    return undefined
  }
  if (
    typeof o.displayLength !== 'number' ||
    !Number.isInteger(o.displayLength) ||
    o.displayLength < 0
  ) {
    return undefined
  }
  if (!isSessionDisplayPreference(o.displayMode)) return undefined
  const updatedAt =
    typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : 0
  return {
    scrollTop: o.scrollTop,
    atBottom: o.atBottom,
    visibleCount: o.visibleCount,
    displayLength: o.displayLength,
    displayMode: o.displayMode,
    updatedAt,
  }
}

/** Drop the oldest snapshots past the cap; corrupt rows are removed on the way. */
function pruneTimelineScroll(storage: Storage): void {
  const entries: Array<{ key: string; updatedAt: number }> = []
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (key === null || !key.startsWith(PREFIX)) continue
    let updatedAt = 0
    try {
      const parsed = parseTimelineScroll(storage.getItem(key) ?? '')
      if (parsed === undefined) {
        storage.removeItem(key)
        i--
        continue
      }
      updatedAt = parsed.updatedAt
    } catch {
      // A throwing getItem is not worth failing the write over; just skip it.
    }
    entries.push({ key, updatedAt })
  }
  if (entries.length <= MAX_ENTRIES) return
  entries.sort((a, b) => a.updatedAt - b.updatedAt)
  for (const entry of entries.slice(0, entries.length - MAX_ENTRIES)) {
    storage.removeItem(entry.key)
  }
}
