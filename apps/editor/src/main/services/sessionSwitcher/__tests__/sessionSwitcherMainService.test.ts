/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, it, expect, vi } from 'vitest'
import {
  CLOSE_TIMEOUT_MS,
  SessionSwitcherMainService,
  createWindowScopedSessionSwitcher,
  summarizeRunningSessionsForPrompt,
} from '../sessionSwitcherMainService.js'
import type {
  IRendererSessionsService,
  RendererSessionSummary,
  SessionStatusCounts,
  SessionSummary,
} from '../../../../shared/ipc/sessionSwitcher.js'

function rendererStub(
  sessions: readonly RendererSessionSummary[] | Promise<never>,
): IRendererSessionsService {
  return {
    _serviceBrand: undefined,
    listSessions: () => (sessions instanceof Promise ? sessions : Promise.resolve(sessions)),
    reveal: () => Promise.resolve(),
    closeSession: () => Promise.resolve(true),
  }
}

const SESSION = (id: string): RendererSessionSummary => ({
  sessionId: id,
  title: `title-${id}`,
  status: 'idle',
  agentId: 'claude-code',
})

describe('SessionSwitcherMainService', () => {
  it('tags each session with windowId + workspaceName', async () => {
    const svc = new SessionSwitcherMainService()
    svc.registerWindow(1, {
      rendererSessions: rendererStub([SESSION('a')]),
      getWorkspaceName: () => 'projA',
      focus: () => {},
    })
    svc.registerWindow(2, {
      rendererSessions: rendererStub([SESSION('b'), SESSION('c')]),
      getWorkspaceName: () => 'projB',
      focus: () => {},
    })

    const all = await svc.getAllSessions()
    expect(all).toHaveLength(3)
    expect(all.find((s) => s.sessionId === 'a')).toMatchObject({
      windowId: 1,
      workspaceName: 'projA',
    })
    expect(all.find((s) => s.sessionId === 'c')).toMatchObject({
      windowId: 2,
      workspaceName: 'projB',
    })
  })

  it('skips windows whose listSessions rejects', async () => {
    const svc = new SessionSwitcherMainService()
    svc.registerWindow(1, {
      rendererSessions: rendererStub(Promise.reject(new Error('dead'))),
      getWorkspaceName: () => 'projA',
      focus: () => {},
    })
    svc.registerWindow(2, {
      rendererSessions: rendererStub([SESSION('b')]),
      getWorkspaceName: () => 'projB',
      focus: () => {},
    })

    const all = await svc.getAllSessions()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ sessionId: 'b', windowId: 2 })
  })

  it('queryAgentSessions keeps failed windows visible for the CLI', async () => {
    const svc = new SessionSwitcherMainService()
    svc.registerWindow(1, {
      rendererSessions: rendererStub(Promise.reject(new Error('dead'))),
      getWorkspaceName: () => 'projA',
      focus: () => {},
    })
    svc.registerWindow(2, {
      rendererSessions: rendererStub([SESSION('b')]),
      getWorkspaceName: () => 'projB',
      focus: () => {},
    })

    const result = await svc.queryAgentSessions()
    expect(result.windowCount).toBe(2)
    expect(result.failedWindows).toEqual([1])
    expect(result.sessions).toHaveLength(1)
    expect(result.sessions[0]).toMatchObject({ sessionId: 'b', windowId: 2 })
  })

  it('drops unregistered windows', async () => {
    const svc = new SessionSwitcherMainService()
    svc.registerWindow(1, {
      rendererSessions: rendererStub([SESSION('a')]),
      getWorkspaceName: () => 'projA',
      focus: () => {},
    })
    svc.unregisterWindow(1)
    expect(await svc.getAllSessions()).toHaveLength(0)
  })

  it('reveal focuses the owning window and forwards to its renderer', async () => {
    const svc = new SessionSwitcherMainService()
    const focus = vi.fn()
    const reveal = vi.fn(() => Promise.resolve())
    svc.registerWindow(7, {
      rendererSessions: {
        _serviceBrand: undefined,
        listSessions: () => Promise.resolve([]),
        reveal,
        closeSession: () => Promise.resolve(false),
      },
      getWorkspaceName: () => 'projA',
      focus,
    })

    await svc.reveal(7, 'sess-1')
    expect(focus).toHaveBeenCalledOnce()
    expect(reveal).toHaveBeenCalledWith('sess-1')
  })

  it('reveal is a no-op for an unknown window', async () => {
    const svc = new SessionSwitcherMainService()
    await expect(svc.reveal(99, 'x')).resolves.toBeUndefined()
  })

  it('closeSession routes to the owning window without focusing it', async () => {
    const svc = new SessionSwitcherMainService()
    const focus = vi.fn()
    const closeSession = vi.fn(() => Promise.resolve(true))
    svc.registerWindow(7, {
      rendererSessions: { ...rendererStub([]), closeSession },
      getWorkspaceName: () => 'projA',
      focus,
    })

    await expect(svc.closeSession(7, 'sess-1')).resolves.toBe(true)
    expect(closeSession).toHaveBeenCalledWith('sess-1')
    expect(focus).not.toHaveBeenCalled()
  })

  it('closeSession reports false for an unknown window', async () => {
    const svc = new SessionSwitcherMainService()
    await expect(svc.closeSession(99, 'x')).resolves.toBe(false)
  })

  it('closeSession reports false when the renderer rejects', async () => {
    const svc = new SessionSwitcherMainService()
    svc.registerWindow(7, {
      rendererSessions: {
        ...rendererStub([]),
        closeSession: () => Promise.reject(new Error('dead')),
      },
      getWorkspaceName: () => 'projA',
      focus: () => {},
    })

    await expect(svc.closeSession(7, 'x')).resolves.toBe(false)
  })

  it('closeSession reports false when the renderer times out', async () => {
    vi.useFakeTimers()
    try {
      const svc = new SessionSwitcherMainService()
      svc.registerWindow(7, {
        rendererSessions: {
          ...rendererStub([]),
          closeSession: () => new Promise<boolean>(() => {}),
        },
        getWorkspaceName: () => 'projA',
        focus: () => {},
      })

      const pending = svc.closeSession(7, 'x')
      await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS)
      await expect(pending).resolves.toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('scoped facade forwards closeSession to the target window', async () => {
    const svc = new SessionSwitcherMainService()
    const closeSession = vi.fn(() => Promise.resolve(false))
    svc.registerWindow(7, {
      rendererSessions: { ...rendererStub([]), closeSession },
      getWorkspaceName: () => 'projA',
      focus: () => {},
    })

    const scoped = createWindowScopedSessionSwitcher(svc, 1)
    await expect(scoped.closeSession(7, 'sess-1')).resolves.toBe(false)
    expect(closeSession).toHaveBeenCalledWith('sess-1')
  })

  it('aggregates counts across windows and rebroadcasts on change', async () => {
    const svc = new SessionSwitcherMainService()
    const seen: SessionStatusCounts[] = []
    svc.onDidChangeCounts((c) => seen.push(c))

    await svc.reportSessionCounts({ running: 1, ask: 0 }, 1)
    await svc.reportSessionCounts({ running: 2, ask: 1 }, 2)
    expect(await svc.getSessionCounts()).toEqual({ running: 3, ask: 1 })
    expect(seen).toEqual([
      { running: 1, ask: 0 },
      { running: 3, ask: 1 },
    ])

    await svc.reportSessionCounts({ running: 0, ask: 0 }, 1)
    expect(await svc.getSessionCounts()).toEqual({ running: 2, ask: 1 })
  })

  it('does not rebroadcast when a window re-reports identical counts', async () => {
    const svc = new SessionSwitcherMainService()
    const seen: SessionStatusCounts[] = []
    svc.onDidChangeCounts((c) => seen.push(c))

    await svc.reportSessionCounts({ running: 1, ask: 0 }, 1)
    await svc.reportSessionCounts({ running: 1, ask: 0 }, 1)
    expect(seen).toHaveLength(1)
  })

  it('drops a closed window from the aggregate and rebroadcasts', async () => {
    const svc = new SessionSwitcherMainService()
    const seen: SessionStatusCounts[] = []
    svc.onDidChangeCounts((c) => seen.push(c))

    await svc.reportSessionCounts({ running: 1, ask: 0 }, 1)
    await svc.reportSessionCounts({ running: 3, ask: 0 }, 2)
    svc.unregisterWindow(2)
    expect(await svc.getSessionCounts()).toEqual({ running: 1, ask: 0 })
    expect(seen[seen.length - 1]).toEqual({ running: 1, ask: 0 })
  })

  it('ignores a report without a windowId', async () => {
    const svc = new SessionSwitcherMainService()
    await svc.reportSessionCounts({ running: 5, ask: 5 })
    expect(await svc.getSessionCounts()).toEqual({ running: 0, ask: 0 })
  })

  it('scoped facade injects its windowId into reports', async () => {
    const svc = new SessionSwitcherMainService()
    const scoped1 = createWindowScopedSessionSwitcher(svc, 1)
    const scoped2 = createWindowScopedSessionSwitcher(svc, 2)

    await scoped1.reportSessionCounts({ running: 1, ask: 0 })
    await scoped2.reportSessionCounts({ running: 3, ask: 1 })
    expect(await scoped1.getSessionCounts()).toEqual({ running: 4, ask: 1 })
  })

  it('reports per-window counts synchronously and zeros for unknown windows', async () => {
    const svc = new SessionSwitcherMainService()
    await svc.reportSessionCounts({ running: 2, ask: 1 }, 7)

    expect(svc.getWindowSessionCounts(7)).toEqual({ running: 2, ask: 1 })
    expect(svc.getWindowSessionCounts(8)).toEqual({ running: 0, ask: 0 })
  })
})

describe('summarizeRunningSessionsForPrompt', () => {
  const summary = (
    sessionId: string,
    windowId: number,
    workspaceName: string,
    status: string,
  ): SessionSummary => ({
    sessionId,
    windowId,
    workspaceName,
    title: sessionId,
    status,
    agentId: 'claude-code',
  })

  it('returns an empty breakdown when no session is running', () => {
    expect(
      summarizeRunningSessionsForPrompt(
        [summary('a', 1, 'projA', 'idle'), summary('b', 2, 'projB', 'dormant')],
        1,
      ),
    ).toEqual({ promptWindowCount: 0, otherWindows: [] })
  })

  it('counts running and background sessions, grouped by window', () => {
    const breakdown = summarizeRunningSessionsForPrompt(
      [
        summary('own-running', 1, 'projA', 'running'),
        summary('own-background', 1, 'projA', 'background'),
        summary('own-idle', 1, 'projA', 'idle'),
        summary('other-running', 2, 'projB', 'running'),
        summary('other-ask', 2, 'projB', 'ask'),
        summary('third-background', 3, 'projC', 'background'),
      ],
      1,
    )

    expect(breakdown).toEqual({
      promptWindowCount: 2,
      otherWindows: [
        { workspaceName: 'projB', count: 1 },
        { workspaceName: 'projC', count: 1 },
      ],
    })
  })

  it('sorts other windows by workspace name and keeps untitled windows', () => {
    const breakdown = summarizeRunningSessionsForPrompt(
      [
        summary('b', 2, 'zeta', 'running'),
        summary('a', 3, 'alpha', 'running'),
        summary('u', 4, '', 'running'),
      ],
      1,
    )

    expect(breakdown.otherWindows).toEqual([
      { workspaceName: '', count: 1 },
      { workspaceName: 'alpha', count: 1 },
      { workspaceName: 'zeta', count: 1 },
    ])
  })

  it('exempts sessions named by the quit initiator (local or durable id)', () => {
    const breakdown = summarizeRunningSessionsForPrompt(
      [
        { ...summary('own-skipped', 1, 'projA', 'running'), agentSessionId: 'durable-own' },
        summary('other-skipped', 2, 'projB', 'background'),
        summary('other-running', 2, 'projB', 'running'),
      ],
      1,
      ['durable-own', 'other-skipped'],
    )

    expect(breakdown).toEqual({
      promptWindowCount: 0,
      otherWindows: [{ workspaceName: 'projB', count: 1 }],
    })
  })
})
