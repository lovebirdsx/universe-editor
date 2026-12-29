/*---------------------------------------------------------------------------------------------
 *  Tests for ExplorerSessionChangesContribution — session-reported file touches refresh
 *  the Explorer without waiting for a filesystem watcher event.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Emitter, URI } from '@universe-editor/platform'
import { ExplorerSessionChangesContribution } from '../ExplorerSessionChangesContribution.js'
import type { ISessionChangeTrackerService } from '../../services/acp/session/sessionChangeTracker.js'
import type { ExplorerTreeService } from '../../services/explorer/ExplorerTreeService.js'

describe('ExplorerSessionChangesContribution', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces a burst into one Explorer notification', () => {
    vi.useFakeTimers()
    const touched = new Emitter<URI>()
    const notify = vi.fn()
    const contribution = new ExplorerSessionChangesContribution(
      { onDidTouchFile: touched.event } as unknown as ISessionChangeTrackerService,
      { notifyPathsChanged: notify } as unknown as ExplorerTreeService,
    )
    const a = URI.file('/ws/a.txt')
    const b = URI.file('/ws/b.txt')

    touched.fire(a)
    touched.fire(b)
    touched.fire(a)
    vi.advanceTimersByTime(100)

    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith([a, b])
    contribution.dispose()
  })

  it('drops a pending batch when disposed', () => {
    vi.useFakeTimers()
    const touched = new Emitter<URI>()
    const notify = vi.fn()
    const contribution = new ExplorerSessionChangesContribution(
      { onDidTouchFile: touched.event } as unknown as ISessionChangeTrackerService,
      { notifyPathsChanged: notify } as unknown as ExplorerTreeService,
    )

    touched.fire(URI.file('/ws/a.txt'))
    contribution.dispose()
    vi.advanceTimersByTime(100)

    expect(notify).not.toHaveBeenCalled()
  })
})
