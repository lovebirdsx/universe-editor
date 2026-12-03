import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearTimelineScroll,
  readTimelineScroll,
  timelineScrollKey,
  writeTimelineScroll,
  type StoredTimelineScroll,
} from '../timelineScrollState.js'

function snapshot(overrides: Partial<StoredTimelineScroll> = {}): StoredTimelineScroll {
  return {
    scrollTop: 120,
    atBottom: false,
    visibleCount: 200,
    displayLength: 400,
    displayMode: 'full',
    updatedAt: 1000,
    ...overrides,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  sessionStorage.clear()
})

describe('timelineScrollState', () => {
  it('round-trips a snapshot per session key', () => {
    writeTimelineScroll('1:s1', snapshot())
    expect(readTimelineScroll('1:s1')).toEqual(snapshot())
    expect(readTimelineScroll('1:other')).toBeUndefined()
  })

  it('removes the entry on clear', () => {
    writeTimelineScroll('1:s1', snapshot())
    clearTimelineScroll('1:s1')
    expect(readTimelineScroll('1:s1')).toBeUndefined()
  })

  it('ignores corrupt JSON and malformed snapshots', () => {
    sessionStorage.setItem(timelineScrollKey('1:s1'), '{not json')
    expect(readTimelineScroll('1:s1')).toBeUndefined()

    sessionStorage.setItem(
      timelineScrollKey('1:s2'),
      JSON.stringify({ scrollTop: 1, atBottom: 'yes' }),
    )
    expect(readTimelineScroll('1:s2')).toBeUndefined()

    sessionStorage.setItem(
      timelineScrollKey('1:s3'),
      JSON.stringify(snapshot({ displayMode: 'bogus' as never })),
    )
    expect(readTimelineScroll('1:s3')).toBeUndefined()
  })

  it('keeps at most 30 sessions, dropping the oldest snapshot', () => {
    for (let i = 0; i < 35; i++) {
      writeTimelineScroll(`1:s${i}`, snapshot({ updatedAt: i }))
    }
    expect(readTimelineScroll('1:s0')).toBeUndefined()
    expect(readTimelineScroll('1:s4')).toBeUndefined()
    expect(readTimelineScroll('1:s5')).toBeDefined()
    expect(readTimelineScroll('1:s34')).toBeDefined()
    expect(sessionStorage.length).toBe(30)
  })

  it('tolerates storage failures instead of breaking the session page', () => {
    const setSpy = vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('storage denied')
    })
    expect(() => writeTimelineScroll('1:s1', snapshot())).not.toThrow()
    expect(() => clearTimelineScroll('1:s1')).not.toThrow()
    setSpy.mockRestore()

    const getSpy = vi.spyOn(sessionStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage denied')
    })
    expect(readTimelineScroll('1:s1')).toBeUndefined()
    getSpy.mockRestore()
  })
})
