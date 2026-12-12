import { describe, expect, it, vi } from 'vitest'
import {
  requestGraphRowsFocus,
  takeGraphRowsFocusRequest,
  type GraphRowsFocusTarget,
} from '../graphRowsFocus.js'

function makeTarget(): GraphRowsFocusTarget {
  return { focusRows: null, focusRowsByGroup: new Map() }
}

describe('graphRowsFocus', () => {
  it('returns the mounted callback result', () => {
    const target = makeTarget()
    const global = vi.fn(() => true)
    const group = vi.fn(() => false)
    target.focusRows = global
    target.focusRowsByGroup.set(7, group)

    expect(requestGraphRowsFocus({}, target)).toBe(true)
    expect(global).toHaveBeenCalledTimes(1)
    expect(requestGraphRowsFocus({}, target, 7)).toBe(false)
    expect(group).toHaveBeenCalledTimes(1)
  })

  it('never falls back to the process-wide callback for a requesting group', () => {
    const target = makeTarget()
    const global = vi.fn(() => true)
    const otherGroup = vi.fn(() => true)
    target.focusRows = global
    target.focusRowsByGroup.set(8, otherGroup)

    expect(requestGraphRowsFocus({}, target, 7)).toBe(false)
    expect(global).not.toHaveBeenCalled()
    expect(otherGroup).not.toHaveBeenCalled()
  })

  it('queues an unmounted request for the component that mounts later', () => {
    const input = {}
    const target = makeTarget()

    expect(requestGraphRowsFocus(input, target, 7)).toBe(false)
    expect(takeGraphRowsFocusRequest(input, 7)).toBe(true)
    expect(takeGraphRowsFocusRequest(input, 7)).toBe(false)
  })

  it('keeps per-group requests independent and supports the group-less request', () => {
    const input = {}
    const target = makeTarget()
    requestGraphRowsFocus(input, target, 7)
    requestGraphRowsFocus(input, target, 8)
    requestGraphRowsFocus(input, target)

    expect(takeGraphRowsFocusRequest(input, 7)).toBe(true)
    expect(takeGraphRowsFocusRequest(input, 7)).toBe(false)
    expect(takeGraphRowsFocusRequest(input, 8)).toBe(true)
    expect(takeGraphRowsFocusRequest(input, undefined)).toBe(true)
    expect(takeGraphRowsFocusRequest(input, undefined)).toBe(false)
  })
})
