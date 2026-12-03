import type {
  MobileDeliveryDetail,
  MobileDeliveryPreview,
  MobileDeliverySummary,
  MobileSessionSummary,
} from '@universe-editor/mobile-protocol'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { StoredCredentials } from '../../credentials.js'
import { strings } from '../../strings.js'
import { sessionSummary } from '../../test/protocolFixtures.js'
import { sessionRouteKey } from '../../state/refs.js'
import { Store } from '../../state/store.js'
import type { MobileClient } from '../../state/mobileClient.js'
import {
  setSessionCloseConfirmEnabled,
  setSessionRemoveConfirmEnabled,
} from '../../session/sessionConfirm.js'
import { InboxPage } from '../InboxPage.js'

const credentials: StoredCredentials = {
  deviceId: 'device-1',
  token: 'token-1',
  pcName: 'PC-A',
  deviceName: 'Phone',
  platform: 'other',
  protocolVersion: 5,
}

function deliverySummary(overrides: Partial<MobileDeliverySummary> = {}): MobileDeliverySummary {
  return {
    deliveryId: 'd-1',
    phase: 'awaiting_push',
    commitCount: 1,
    dirtySource: false,
    mainBranch: 'main',
    updatedAt: 2_000,
    canConfirmPush: true,
    canRetry: false,
    canUndo: true,
    sync: { synced: 0, upToDate: 0, skipped: 0, failed: 0 },
    ...overrides,
  }
}

function idle(
  localId: string,
  overrides: Partial<MobileSessionSummary> = {},
): MobileSessionSummary {
  return sessionSummary(localId, {
    status: 'idle',
    displayStatus: 'completed',
    bucket: 'completed',
    ...overrides,
  })
}

function rowOf(session: MobileSessionSummary): HTMLElement {
  const row = screen
    .getAllByTestId('inbox-session-row')
    .find((element) => element.dataset.sessionKey === sessionRouteKey(session.ref))
  if (row === undefined) throw new Error(`row ${session.ref.localId} not rendered`)
  return row
}

const commit = {
  sha: 'abc12345',
  shortSha: 'abc12345',
  subject: 'feat: deliver this',
  author: 'testuser',
  authoredAt: '2026-01-01T00:00:00.000Z',
}

const previewFixture: MobileDeliveryPreview = {
  source: {
    worktreeName: 'feature',
    head: 'abc12345',
    dirty: false,
    changedFileCount: 0,
    untrackedCount: 0,
    isMainWorktree: false,
  },
  target: {
    mainWorktreeName: 'main',
    mainBranch: 'main',
    remote: 'origin',
    remoteBranch: 'main',
    upstreamRef: 'origin/main',
    baseSha: 'base1234',
    mainHead: 'main1234',
    upstreamHead: 'main1234',
    aheadOfUpstream: 0,
  },
  commits: [commit],
  blockers: [],
  warnings: [],
  forkSupported: true,
  expectation: {
    mainHead: 'main1234',
    mainBranch: 'main',
    targetBranch: 'main',
    remote: 'origin',
    remoteBranch: 'main',
    upstreamRef: 'origin/main',
    upstreamHead: 'main1234',
    sourceHead: 'abc12345',
    baseSha: 'base1234',
    commits: ['abc12345'],
  },
}

const detailFixture: MobileDeliveryDetail = {
  summary: deliverySummary(),
  source: { worktreeName: 'feature', head: 'abc12345', dirty: false },
  target: {
    mainWorktreeName: 'main',
    mainBranch: 'main',
    remote: 'origin',
    remoteBranch: 'main',
    upstreamRef: 'origin/main',
    baseSha: 'base1234',
    mainHead: 'main1234',
  },
  commits: [commit],
  conflictFiles: [],
  syncResults: [],
}

function createClient(
  sessions: readonly MobileSessionSummary[],
  detail: MobileDeliveryDetail = detailFixture,
) {
  const inboxStore = new Store({ sessions, seq: 1, hasSnapshot: true })
  const socketStore = new Store<'connected'>('connected')
  const diagnosisStore = new Store<undefined>(undefined)
  return {
    ensureAccountUsage: vi.fn(),
    refreshAccountUsage: vi.fn(),
    getInboxStore: () => inboxStore,
    getSocketStateStore: () => socketStore,
    getConnectionDiagnosisStore: () => diagnosisStore,
    listWorkspaces: vi.fn(async () => []),
    retryDiagnosis: vi.fn(),
    retryConnection: vi.fn(),
    closeSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    previewDelivery: vi.fn(async () => previewFixture),
    startDelivery: vi.fn(async () => ({ deliveryId: 'd-1' })),
    getDelivery: vi.fn(async () => detail),
    confirmDeliveryPush: vi.fn(async () => {}),
    retryDelivery: vi.fn(async () => {}),
    undoDelivery: vi.fn(async () => {}),
    openDeliveryMainWorktree: vi.fn(async () => {}),
  } as unknown as MobileClient
}

function renderPage(
  client: MobileClient,
  onOpenSession = vi.fn(),
  onDeliveryNotice = vi.fn(),
  onNotice = vi.fn(),
): void {
  render(
    <InboxPage
      client={client}
      credentials={credentials}
      onDismissNotice={vi.fn()}
      onNotice={onNotice}
      onDeliveryNotice={onDeliveryNotice}
      onOpenSession={onOpenSession}
      onOpenSessions={vi.fn()}
      onNewSession={vi.fn()}
      onUnpair={vi.fn()}
    />,
  )
}

function swipeRow(): void {
  const row = screen.getByTestId('inbox-session-row')
  fireEvent.pointerDown(row, { clientX: 240, clientY: 20, button: 0, pointerId: 1 })
  fireEvent.pointerMove(row, { clientX: 100, clientY: 22, pointerId: 1 })
  fireEvent.pointerUp(row, { clientX: 100, clientY: 22, pointerId: 1 })
}

describe('InboxPage account usage', () => {
  it('does not expose or request account usage', () => {
    const client = createClient([sessionSummary('s1')])
    renderPage(client)

    expect(screen.getByTestId('inbox-session-row')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /额度/u })).toBeNull()
    expect(client.ensureAccountUsage).not.toHaveBeenCalled()
    expect(client.refreshAccountUsage).not.toHaveBeenCalled()
  })
})

describe('InboxPage session confirmations', () => {
  it('confirms removal from the swipe action by default', () => {
    const client = createClient([sessionSummary('s1')])
    renderPage(client)

    swipeRow()
    fireEvent.click(screen.getByTestId('inbox-session-remove-action'))

    expect(screen.getByTestId('inbox-session-remove-sheet')).toBeTruthy()
    expect(client.deleteSession).not.toHaveBeenCalled()
  })

  it('removes directly from the swipe action once the preference is off', async () => {
    setSessionRemoveConfirmEnabled(false)
    const client = createClient([sessionSummary('s1')])
    renderPage(client)

    swipeRow()
    fireEvent.click(screen.getByTestId('inbox-session-remove-action'))

    expect(screen.queryByTestId('inbox-session-remove-sheet')).toBeNull()
    await waitFor(() =>
      expect(client.deleteSession).toHaveBeenCalledWith(expect.objectContaining({ localId: 's1' })),
    )
  })

  it('closes a working session directly from the swipe action once the preference is off', async () => {
    setSessionCloseConfirmEnabled(false)
    const client = createClient([sessionSummary('s1')])
    renderPage(client)

    swipeRow()
    fireEvent.click(screen.getByTestId('inbox-session-close-action'))

    expect(screen.queryByTestId('inbox-session-close-sheet')).toBeNull()
    await waitFor(() =>
      expect(client.closeSession).toHaveBeenCalledWith(expect.objectContaining({ localId: 's1' })),
    )
  })
})

describe('InboxPage delivery', () => {
  it('opens the preview sheet from the row without opening the session', async () => {
    const client = createClient([sessionSummary('s1', { deliveryAvailable: true })])
    const onOpenSession = vi.fn()
    renderPage(client, onOpenSession)

    fireEvent.click(screen.getByTestId('inbox-delivery-action'))

    expect(onOpenSession).not.toHaveBeenCalled()
    expect(await screen.findByTestId('delivery-confirm-sheet')).toBeTruthy()
    expect(client.previewDelivery).toHaveBeenCalledWith(expect.objectContaining({ localId: 's1' }))
    expect(await screen.findByTestId('delivery-commits')).toBeTruthy()
  })

  it('opens the detail sheet from an existing delivery badge', async () => {
    const client = createClient([
      sessionSummary('s1', { delivery: deliverySummary(), deliveryAvailable: true }),
    ])
    const onOpenSession = vi.fn()
    renderPage(client, onOpenSession)

    fireEvent.click(screen.getByTestId('inbox-delivery-badge'))

    expect(onOpenSession).not.toHaveBeenCalled()
    expect(await screen.findByTestId('delivery-detail-sheet')).toBeTruthy()
    expect(client.getDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ localId: 's1' }),
      'd-1',
    )
  })

  it('hides the start action once synced and re-delivers from the detail sheet', async () => {
    const synced = deliverySummary({
      phase: 'synced',
      canConfirmPush: false,
      canRetry: false,
    })
    const client = createClient(
      [sessionSummary('s1', { delivery: synced, deliveryAvailable: true })],
      { ...detailFixture, summary: synced },
    )
    renderPage(client)

    expect(screen.queryByTestId('inbox-delivery-action')).toBeNull()

    fireEvent.click(screen.getByTestId('inbox-delivery-badge'))
    fireEvent.click(await screen.findByTestId('delivery-start-again'))

    expect(client.previewDelivery).toHaveBeenCalledWith(expect.objectContaining({ localId: 's1' }))
    expect(await screen.findByTestId('delivery-confirm-sheet')).toBeTruthy()
  })

  it('keeps the delivery badge on the same badge row', () => {
    const client = createClient([
      sessionSummary('s1', {
        authority: 'remote',
        delivery: deliverySummary({ phase: 'synced', canConfirmPush: false }),
        deliveryAvailable: true,
      }),
    ])
    renderPage(client)

    const badgesRow = screen.getByTestId('inbox-delivery-badge').closest('.session-card__badges')
    expect(badgesRow).not.toBeNull()
    expect(badgesRow?.textContent).toContain('远程')
  })

  it('opens the detail instead of a duplicate start while a delivery needs the user', async () => {
    const client = createClient([
      sessionSummary('s1', { delivery: deliverySummary(), deliveryAvailable: true }),
    ])
    renderPage(client)

    expect(screen.queryByTestId('inbox-delivery-action')).toBeNull()
    expect(screen.getByTestId('inbox-delivery-badge')).toBeTruthy()

    fireEvent.click(screen.getByTestId('inbox-delivery-badge'))
    expect(await screen.findByTestId('delivery-detail-sheet')).toBeTruthy()
  })

  it('shows the pushable count in the inbox summary bar', () => {
    const client = createClient([
      sessionSummary('s1', { delivery: deliverySummary() }),
      sessionSummary('s2', {
        delivery: deliverySummary({ deliveryId: 'd-2', phase: 'synced', canConfirmPush: false }),
      }),
    ])
    renderPage(client)

    const bar = screen.getByTestId('inbox-delivery-summary')
    expect(bar.textContent).toContain('1 条待推送')
  })

  it('shows the running phase in the inbox summary bar', () => {
    const client = createClient([
      sessionSummary('s1', { delivery: deliverySummary({ phase: 'pushing' }) }),
    ])
    renderPage(client)

    expect(screen.getByTestId('inbox-delivery-summary-active').textContent).toBe(
      strings.deliveryPhaseLabel('pushing'),
    )
  })

  it('closes the confirm sheet before the background start resolves', async () => {
    const client = createClient([sessionSummary('s1', { deliveryAvailable: true })])
    let resolveStart: (value: { deliveryId: string }) => void = () => undefined
    vi.mocked(client.startDelivery).mockReturnValue(
      new Promise((resolve) => {
        resolveStart = resolve
      }),
    )
    renderPage(client)

    fireEvent.click(screen.getByTestId('inbox-delivery-action'))
    fireEvent.click(await screen.findByTestId('delivery-start'))

    expect(screen.queryByTestId('delivery-confirm-sheet')).toBeNull()
    expect(client.startDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ localId: 's1' }),
      previewFixture.expectation,
    )
    expect(screen.getByTestId('inbox-delivery-starting')).toBeTruthy()

    resolveStart({ deliveryId: 'd-1' })
    await waitFor(() => expect(screen.queryByTestId('inbox-delivery-starting')).toBeNull())
  })

  it('reports a background start failure through the delivery notice', async () => {
    const client = createClient([sessionSummary('s1', { deliveryAvailable: true })])
    vi.mocked(client.startDelivery).mockRejectedValue(new Error('offline'))
    const onDeliveryNotice = vi.fn()
    renderPage(client, vi.fn(), onDeliveryNotice)

    fireEvent.click(screen.getByTestId('inbox-delivery-action'))
    fireEvent.click(await screen.findByTestId('delivery-start'))

    await waitFor(() => expect(onDeliveryNotice).toHaveBeenCalledTimes(1))
    expect(onDeliveryNotice.mock.calls[0]?.[0]).toContain('Session s1')
  })

  it('closes the push confirmation before the background push resolves', async () => {
    const client = createClient([
      sessionSummary('s1', { delivery: deliverySummary(), deliveryAvailable: true }),
    ])
    let resolvePush: () => void = () => undefined
    vi.mocked(client.confirmDeliveryPush).mockReturnValue(
      new Promise<void>((resolve) => {
        resolvePush = resolve
      }),
    )
    renderPage(client)

    fireEvent.click(screen.getByTestId('inbox-delivery-badge'))
    fireEvent.click(await screen.findByTestId('delivery-confirm-push'))
    fireEvent.click(await screen.findByTestId('delivery-push-confirm-sheet-confirm'))

    expect(screen.queryByTestId('delivery-detail-sheet')).toBeNull()
    expect(client.confirmDeliveryPush).toHaveBeenCalledWith(
      expect.objectContaining({ localId: 's1' }),
      'd-1',
    )

    resolvePush()
  })

  it('reports a push start failure after closing the confirmation', async () => {
    const client = createClient([
      sessionSummary('s1', { delivery: deliverySummary(), deliveryAvailable: true }),
    ])
    vi.mocked(client.confirmDeliveryPush).mockRejectedValue(new Error('offline'))
    const onNotice = vi.fn()
    renderPage(client, vi.fn(), vi.fn(), onNotice)

    fireEvent.click(screen.getByTestId('inbox-delivery-badge'))
    fireEvent.click(await screen.findByTestId('delivery-confirm-push'))
    fireEvent.click(await screen.findByTestId('delivery-push-confirm-sheet-confirm'))

    await waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('delivery-detail-sheet')).toBeNull()
  })

  it('does not re-preview when the inbox updates during confirmation', async () => {
    const client = createClient([sessionSummary('s1', { deliveryAvailable: true })])
    renderPage(client)

    fireEvent.click(screen.getByTestId('inbox-delivery-action'))
    await screen.findByTestId('delivery-commits')
    expect(client.previewDelivery).toHaveBeenCalledTimes(1)

    act(() => {
      client.getInboxStore().setState({
        sessions: [sessionSummary('s1', { deliveryAvailable: true, updatedAt: 2_000 })],
        seq: 2,
        hasSnapshot: true,
      })
    })
    expect(client.previewDelivery).toHaveBeenCalledTimes(1)
  })

  it('follows the live delivery id after a retry replaces the record', async () => {
    const failed = deliverySummary({ phase: 'failed', canConfirmPush: false, canRetry: true })
    const client = createClient(
      [sessionSummary('s1', { delivery: failed, deliveryAvailable: true })],
      { ...detailFixture, summary: failed },
    )
    renderPage(client)

    fireEvent.click(screen.getByTestId('inbox-delivery-badge'))
    expect(await screen.findByTestId('delivery-detail-sheet')).toBeTruthy()
    expect(client.getDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ localId: 's1' }),
      'd-1',
    )

    const replacement = deliverySummary({
      deliveryId: 'd-2',
      phase: 'committing',
      canConfirmPush: false,
      canRetry: false,
    })
    act(() => {
      client.getInboxStore().setState({
        sessions: [
          sessionSummary('s1', {
            delivery: replacement,
            deliveryAvailable: true,
            updatedAt: 2_000,
          }),
        ],
        seq: 2,
        hasSnapshot: true,
      })
    })

    await waitFor(() =>
      expect(client.getDelivery).toHaveBeenCalledWith(
        expect.objectContaining({ localId: 's1' }),
        'd-2',
      ),
    )
  })

  it('keeps the delivery action off a running representative', () => {
    const running = sessionSummary('running', { updatedAt: 1_000 })
    const sibling = idle('sibling', { updatedAt: 5_000, deliveryAvailable: true })
    const client = createClient([running, sibling])
    renderPage(client)

    expect(screen.queryByTestId('inbox-delivery-action')).toBeNull()
  })

  it('opens a sibling record from its own row with its own session', async () => {
    const representative = idle('rep', { updatedAt: 3_000 })
    const source = idle('source', {
      updatedAt: 1_000,
      delivery: deliverySummary({ deliveryId: 'd-2', phase: 'failed', canConfirmPush: false }),
    })
    const client = createClient([representative, source])
    renderPage(client)

    const badges = screen.getAllByTestId('inbox-delivery-badge')
    expect(badges).toHaveLength(1)
    expect(within(rowOf(representative)).queryByTestId('inbox-delivery-badge')).toBeNull()
    fireEvent.click(within(rowOf(source)).getByTestId('inbox-delivery-badge'))

    expect(await screen.findByTestId('delivery-detail-sheet')).toBeTruthy()
    expect(client.getDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ localId: 'source' }),
      'd-2',
    )
  })

  it('re-delivers a synced record through its own session', async () => {
    const synced = deliverySummary({ phase: 'synced', canConfirmPush: false, canRetry: false })
    const representative = idle('rep', { updatedAt: 3_000 })
    const source = idle('source', { updatedAt: 1_000, delivery: synced })
    const client = createClient([representative, source], { ...detailFixture, summary: synced })
    renderPage(client)

    fireEvent.click(within(rowOf(source)).getByTestId('inbox-delivery-badge'))
    fireEvent.click(await screen.findByTestId('delivery-start-again'))

    expect(client.previewDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ localId: 'source' }),
    )
    expect(await screen.findByTestId('delivery-confirm-sheet')).toBeTruthy()
  })

  it('keeps the starting state on the row that started it', async () => {
    const first = idle('first', { updatedAt: 2_000, deliveryAvailable: true })
    const second = idle('second', { updatedAt: 1_000, deliveryAvailable: true })
    const client = createClient([first, second])
    let resolveStart: (value: { deliveryId: string }) => void = () => undefined
    vi.mocked(client.startDelivery).mockReturnValue(
      new Promise((resolve) => {
        resolveStart = resolve
      }),
    )
    renderPage(client)

    fireEvent.click(screen.getByTestId('inbox-delivery-action'))
    fireEvent.click(await screen.findByTestId('delivery-start'))
    expect(within(rowOf(first)).getByTestId('inbox-delivery-starting')).toBeTruthy()

    act(() => {
      client.getInboxStore().setState({
        sessions: [
          { ...first, updatedAt: 1_000 },
          { ...second, updatedAt: 9_000 },
        ],
        seq: 2,
        hasSnapshot: true,
      })
    })
    expect(within(rowOf(first)).getByTestId('inbox-delivery-starting')).toBeTruthy()
    expect(screen.queryByTestId('inbox-delivery-action')).toBeNull()
    expect(within(rowOf(second)).getByTestId('inbox-delivery-busy')).toBeTruthy()

    await act(async () => {
      resolveStart({ deliveryId: 'd-1' })
      await Promise.resolve()
    })
  })

  it('does not offer a second delivery while a sibling one awaits push', () => {
    const representative = idle('rep', { updatedAt: 3_000, deliveryAvailable: true })
    const sibling = idle('sibling', { updatedAt: 1_000, delivery: deliverySummary() })
    const client = createClient([representative, sibling])
    renderPage(client)

    expect(screen.queryByTestId('inbox-delivery-action')).toBeNull()
    expect(within(rowOf(representative)).getByTestId('inbox-delivery-busy')).toBeTruthy()
    expect(within(rowOf(sibling)).getByTestId('inbox-delivery-badge')).toBeTruthy()
  })

  it('keeps the summary bar consistent with per-session badges', () => {
    const representative = idle('rep', {
      updatedAt: 3_000,
      delivery: deliverySummary({ phase: 'synced', canConfirmPush: false }),
    })
    const sibling = idle('sibling', {
      updatedAt: 1_000,
      delivery: deliverySummary({ deliveryId: 'd-2' }),
    })
    const client = createClient([representative, sibling])
    renderPage(client)

    expect(screen.getAllByTestId('inbox-delivery-badge')).toHaveLength(2)
    expect(screen.getByTestId('inbox-delivery-summary').textContent).toContain('1 条待推送')
  })
})
