/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/workbench/remote/remoteRowActions.ts
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { dotStateOf, remoteRowPrimaryAction } from '../remoteRowActions.js'

describe('dotStateOf', () => {
  it('maps connected states onto the four dot buckets', () => {
    expect(dotStateOf('connected')).toBe('connected')
    expect(dotStateOf('reconnecting')).toBe('connecting')
    expect(dotStateOf('deploying')).toBe('connecting')
    expect(dotStateOf('forwarding')).toBe('connecting')
    expect(dotStateOf('handshaking')).toBe('connecting')
    expect(dotStateOf('failed')).toBe('failed')
    expect(dotStateOf(undefined)).toBe('idle')
    expect(dotStateOf('idle')).toBe('idle')
    expect(dotStateOf('disposed')).toBe('idle')
  })

  it('shows the paused bucket regardless of the last connection state', () => {
    expect(dotStateOf('connected', true)).toBe('paused')
    expect(dotStateOf('failed', true)).toBe('paused')
    expect(dotStateOf(undefined, true)).toBe('paused')
    expect(dotStateOf('connected', false)).toBe('connected')
  })
})

describe('remoteRowPrimaryAction', () => {
  it('opens a folder on the host when the connection is live', () => {
    expect(remoteRowPrimaryAction('connected')).toBe('remote.openFolder')
  })

  it('retries a failed connection', () => {
    expect(remoteRowPrimaryAction('failed')).toBe('remote.retryConnection')
  })

  it('connects for targets with no live connection (or an idle/disposed one)', () => {
    expect(remoteRowPrimaryAction(undefined)).toBe('remote.connectToHost')
    expect(remoteRowPrimaryAction('idle')).toBe('remote.connectToHost')
    expect(remoteRowPrimaryAction('disposed')).toBe('remote.connectToHost')
  })

  it('has no primary action for in-flight states', () => {
    expect(remoteRowPrimaryAction('reconnecting')).toBeNull()
    expect(remoteRowPrimaryAction('deploying')).toBeNull()
    expect(remoteRowPrimaryAction('forwarding')).toBeNull()
    expect(remoteRowPrimaryAction('handshaking')).toBeNull()
  })

  it('never resumes a paused host through click or Enter', () => {
    expect(remoteRowPrimaryAction('connected', true)).toBeNull()
    expect(remoteRowPrimaryAction('failed', true)).toBeNull()
    expect(remoteRowPrimaryAction(undefined, true)).toBeNull()
  })
})
