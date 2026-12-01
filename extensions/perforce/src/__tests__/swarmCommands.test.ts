import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The module is fully mocked below; importing `commands` here yields the mock's
// registerCommand/executeCommand spies for the poller-driving assertions.
import { commands, window, workspace } from '@universe-editor/extension-api'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  getReview: vi.fn(),
  listComments: vi.fn(),
  getTransitions: vi.fn(),
  obliterateReview: vi.fn(),
  printRevisionResult: vi.fn(),
  printRevisionBytesResult: vi.fn(),
  printRevisionForReview: vi.fn(),
  describeChangeFiles: vi.fn(),
  unshelveFiles: vi.fn(),
  dashboard: vi.fn(),
  showErrorMessage: vi.fn(),
  invalidateCredential: vi.fn(),
  /** Shared across instances: counts SwarmClient rebuilds (dispose-then-construct). */
  clientDispose: vi.fn(),
  /** The active PerforceClient's commit-bar availability hook (setSwarmAvailable +
   *  the refresh that re-renders the SCM accept-input actions). */
  clientSetSwarmAvailable: vi.fn(),
  clientRefresh: vi.fn(),
  /** Stable status-bar item so tests can assert show/hide across a refresh. */
  statusItem: {
    text: '',
    tooltip: '',
    command: '',
    show: vi.fn(),
    hide: vi.fn(),
    dispose: vi.fn(),
  },
  /** Listeners captured from `workspace.onDidChangeConfiguration`. */
  configListeners: new Set<(e: { affectsConfiguration(key: string): boolean }) => void>(),
  /** The `#` chat provider the module registers (agent prompt input). */
  registerChatContextProvider: vi.fn(() => ({ dispose: vi.fn() })),
  listReviews: vi.fn(),
  /** Echoes the first row, mirroring `showQuickPick` filling an async picker and
   *  the user accepting its first entry. */
  showQuickPick: vi.fn(
    async (items: Promise<readonly unknown[]> | readonly unknown[]) => (await items)[0],
  ),
}))

vi.mock('@universe-editor/extension-api', () => ({
  StatusBarAlignment: { Left: 1 },
  chat: { registerChatContextProvider: mocks.registerChatContextProvider },
  commands: {
    registerCommand: vi.fn((id: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(id, handler)
      return { dispose: vi.fn() }
    }),
    executeCommand: vi.fn(),
  },
  window: {
    createStatusBarItem: vi.fn(() => mocks.statusItem),
    showErrorMessage: mocks.showErrorMessage,
    showInformationMessage: vi.fn(),
    showQuickPick: mocks.showQuickPick,
    showWarningMessage: vi.fn(),
  },
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn(async (key: string, fallback: unknown) =>
        key === 'swarm.url' ? 'https://swarm.example.com/' : fallback,
      ),
    })),
    onDidChangeConfiguration: vi.fn(
      (listener: (e: { affectsConfiguration(key: string): boolean }) => void) => {
        mocks.configListeners.add(listener)
        return { dispose: () => mocks.configListeners.delete(listener) }
      },
    ),
  },
}))

vi.mock('../swarm/swarmClient.js', () => ({
  SwarmClient: class {
    getReview = mocks.getReview
    listComments = mocks.listComments
    getTransitions = mocks.getTransitions
    obliterateReview = mocks.obliterateReview
    listReviews = mocks.listReviews
    dashboard = mocks.dashboard
    invalidateCredential = mocks.invalidateCredential
    dispose = mocks.clientDispose
  },
}))

const { registerSwarmCommands } = await import('../swarm/swarmCommands.js')
const { SwarmError, SwarmErrorCode } = await import('../swarm/swarmApi.js')
const { EXPECTED_COMMAND_FAILURE_NAME } =
  await import('@universe-editor/extensions-common/expected-command-failure')

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  isTraceEnabled: vi.fn(async () => false),
}

describe('registerSwarmCommands applyToLocal', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    mocks.unshelveFiles.mockReset()
    mocks.unshelveFiles.mockResolvedValue({ applied: [], skipped: [], keptOpen: [] })
    logger.warn.mockClear()
    registerSwarmCommands(
      {
        active: {
          user: 'devuser',
          p4Service: {},
          unshelveFiles: mocks.unshelveFiles,
        },
      } as never,
      logger,
    )
  })

  it('forwards the files/force/stream/workspaceRoot request to unshelveFiles', async () => {
    const result = await mocks.handlers.get('perforce.swarm.applyToLocal')?.({
      change: '900',
      files: [
        { depotFile: '//depot/streams/review/a.ts', status: 'A' },
        { depotFile: '//depot/streams/review/b.ts', status: 'M' },
        { depotFile: '//depot/streams/review/a.ts', status: 'D' },
        { depotFile: '', status: 'M' },
        '//depot/streams/review/c.ts',
      ],
      force: true,
      stream: 'depot/streams/review',
      intoChangelist: false,
      workspaceRoot: '/ws',
      includeOutside: true,
    })

    expect(mocks.unshelveFiles).toHaveBeenCalledWith(
      '900',
      [
        { depotFile: '//depot/streams/review/a.ts', status: 'A' },
        { depotFile: '//depot/streams/review/b.ts', status: 'M' },
        { depotFile: '//depot/streams/review/c.ts', status: 'M' },
      ],
      {
        intoChangelist: false,
        includeOutside: true,
        workspaceRoot: '/ws',
        force: true,
        stream: '//depot/streams/review',
      },
    )
    expect(result).toEqual({ applied: [], skipped: [], keptOpen: [] })
  })

  it('accepts the legacy depotFiles list as status M and never forces it', async () => {
    await mocks.handlers.get('perforce.swarm.applyToLocal')?.({
      change: '900',
      depotFiles: ['//depot/src/a.ts', '//depot/src/b.ts'],
      stream: '//depot/streams/review',
      force: true,
    })

    expect(mocks.unshelveFiles).toHaveBeenCalledWith(
      '900',
      [
        { depotFile: '//depot/src/a.ts', status: 'M' },
        { depotFile: '//depot/src/b.ts', status: 'M' },
      ],
      {
        intoChangelist: true,
        includeOutside: false,
        force: true,
        stream: '//depot/streams/review',
      },
    )
  })

  it('downgrades force when the stream spec is unusable', async () => {
    await mocks.handlers.get('perforce.swarm.applyToLocal')?.({
      change: '900',
      files: [{ depotFile: '//depot/src/a.ts', status: 'M' }],
      force: true,
      stream: '//depot/streams/review@1',
    })

    expect(mocks.unshelveFiles).toHaveBeenCalledWith(
      '900',
      [{ depotFile: '//depot/src/a.ts', status: 'M' }],
      { intoChangelist: true, includeOutside: false },
    )
    expect(logger.warn).toHaveBeenCalledWith(
      'cmd',
      expect.stringContaining('force requested without a usable review stream'),
    )
  })

  it('returns an empty result when no file survives parsing', async () => {
    const result = await mocks.handlers.get('perforce.swarm.applyToLocal')?.({
      change: '900',
      files: [{ depotFile: '', status: 'M' }, 42],
    })

    expect(result).toEqual({ applied: [], skipped: [], keptOpen: [] })
    expect(mocks.unshelveFiles).not.toHaveBeenCalled()
  })
})

describe('registerSwarmCommands review operations', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    mocks.getReview.mockReset()
    mocks.listComments.mockReset()
    mocks.getTransitions.mockReset()
    mocks.obliterateReview.mockReset()
    mocks.printRevisionResult.mockReset()
    mocks.printRevisionBytesResult.mockReset()
    mocks.printRevisionForReview.mockReset()
    mocks.describeChangeFiles.mockReset()
    mocks.dashboard.mockReset()
    mocks.showErrorMessage.mockReset()
    logger.debug.mockClear()
    logger.info.mockClear()
    logger.warn.mockClear()
    logger.error.mockClear()

    registerSwarmCommands(
      {
        active: {
          user: 'devuser',
          p4Service: {},
          printRevisionResult: mocks.printRevisionResult,
          printRevisionBytesResult: mocks.printRevisionBytesResult,
          printRevisionForReview: mocks.printRevisionForReview,
          describeChangeFiles: mocks.describeChangeFiles,
        },
      } as never,
      logger,
    )
  })

  it('forwards getTransitions to the server-authoritative client operation', async () => {
    const transitions = [{ state: 'approved', label: 'Approve' }]
    mocks.getTransitions.mockResolvedValue(transitions)

    const result = await mocks.handlers.get('perforce.swarm.getTransitions')?.('1001')

    // No force argument → a plain cached read (the renderer only forces when
    // the review's `updated` stamp moved).
    expect(mocks.getTransitions).toHaveBeenCalledWith('1001', false)
    expect(result).toEqual(transitions)
  })

  it('passes force through to the client so a moved `updated` stamp bypasses the TTL cache', async () => {
    const transitions = [{ state: 'approved', label: 'Approve' }]
    mocks.getTransitions.mockResolvedValue(transitions)

    const result = await mocks.handlers.get('perforce.swarm.getTransitions')?.('1001', true, true)

    expect(mocks.getTransitions).toHaveBeenCalledWith('1001', true)
    expect(result).toEqual(transitions)
  })

  it('getTransitions with silent rethrows instead of raising UI (poll-driven path)', async () => {
    mocks.getTransitions.mockRejectedValue(new SwarmError(SwarmErrorCode.Network, 'boom'))

    const promise = mocks.handlers.get('perforce.swarm.getTransitions')?.(
      '1001',
      false,
      true,
    ) as Promise<unknown>
    const rejection = (await promise.then(
      () => undefined,
      (e: unknown) => e as Error & { code?: unknown },
    )) as (Error & { code?: unknown }) | undefined

    expect(rejection?.name).toBe(EXPECTED_COMMAND_FAILURE_NAME)
    expect(rejection?.code).toBe(SwarmErrorCode.Network)
    expect(rejection?.message).toBe('boom')
    expect(mocks.showErrorMessage).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('getReview with silent rethrows the expected-failure marker (restore-driven read)', async () => {
    mocks.getReview.mockRejectedValue(new SwarmError(SwarmErrorCode.Network, 'timed out'))

    const promise = mocks.handlers.get('perforce.swarm.getReview')?.(
      { reviewId: '1001' },
      true,
    ) as Promise<unknown>
    const rejection = (await promise.then(
      () => undefined,
      (e: unknown) => e as Error & { code?: unknown },
    )) as (Error & { code?: unknown }) | undefined

    expect(mocks.getReview).toHaveBeenCalledWith('1001', undefined)
    expect(rejection?.name).toBe(EXPECTED_COMMAND_FAILURE_NAME)
    expect(rejection?.code).toBe(SwarmErrorCode.Network)
    expect(rejection?.message).toBe('timed out')
    expect(mocks.showErrorMessage).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith('cmd', expect.stringContaining('(silent)'))
  })

  it('getReview without silent keeps the toast + fallback path', async () => {
    mocks.getReview.mockRejectedValue(new SwarmError(SwarmErrorCode.Network, 'boom'))

    const result = await mocks.handlers.get('perforce.swarm.getReview')?.({ reviewId: '1001' })

    expect(result).toBeUndefined()
    expect(mocks.showErrorMessage).toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith('cmd', expect.stringContaining('getReview #1001'))
  })

  it('listComments with silent rethrows the expected-failure marker (diff-tab read)', async () => {
    mocks.listComments.mockRejectedValue(new SwarmError(SwarmErrorCode.Network, 'timed out'))

    const promise = mocks.handlers.get('perforce.swarm.listComments')?.(
      { reviewId: '1001' },
      true,
    ) as Promise<unknown>
    const rejection = (await promise.then(
      () => undefined,
      (e: unknown) => e as Error & { code?: unknown },
    )) as (Error & { code?: unknown }) | undefined

    expect(rejection?.name).toBe(EXPECTED_COMMAND_FAILURE_NAME)
    expect(rejection?.code).toBe(SwarmErrorCode.Network)
    expect(rejection?.message).toBe('timed out')
    expect(mocks.showErrorMessage).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('forwards obliterateReview and returns true on success', async () => {
    mocks.obliterateReview.mockResolvedValue(undefined)

    const result = await mocks.handlers.get('perforce.swarm.obliterateReview')?.({
      reviewId: '1001',
    })

    expect(mocks.obliterateReview).toHaveBeenCalledWith('1001')
    expect(result).toBe(true)
  })

  // getFileContentBytes backs the spreadsheet (xlsx) webview diff: it must return
  // the raw revision bytes base64-encoded so the zip isn't corrupted by UTF-8
  // decoding on the way to the Excel extension. (Previously covered end-to-end by
  // the swarmSpreadsheetDiff e2e, which was dropped to keep the perforce suite off
  // the non-kernel Excel extension.)
  it('base64-encodes raw revision bytes without utf8 corruption', async () => {
    // Bytes that are NOT valid UTF-8 (0xff 0xfe 0x00) — the xlsx-zip failure mode.
    const raw = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00, 0x01])
    mocks.printRevisionBytesResult.mockResolvedValue({ bytes: raw })

    const result = await mocks.handlers.get('perforce.swarm.getFileContentBytes')?.({
      depotFile: '//depot/x.xlsx',
      revision: '@=900',
    })

    expect(mocks.printRevisionBytesResult).toHaveBeenCalledWith('//depot/x.xlsx@=900', false)
    expect(result).toEqual({ content: raw.toString('base64') })
    expect(Buffer.from((result as { content: string }).content, 'base64')).toEqual(raw)
  })

  it('passes the immutable flag through to printRevisionBytesResult', async () => {
    mocks.printRevisionBytesResult.mockResolvedValue({ bytes: Buffer.from('x') })

    await mocks.handlers.get('perforce.swarm.getFileContentBytes')?.({
      depotFile: '//depot/x.xlsx',
      revision: '@=900',
      immutable: true,
    })

    expect(mocks.printRevisionBytesResult).toHaveBeenCalledWith('//depot/x.xlsx@=900', true)
  })

  it('rejects a revision that is not a bare #rev or @=change (filespec guard)', async () => {
    for (const revision of ['@=900 //evil', '#1; rm', 'head', '']) {
      const result = await mocks.handlers.get('perforce.swarm.getFileContentBytes')?.({
        depotFile: '//depot/x.xlsx',
        revision,
      })
      expect(result).toEqual({ content: '', error: 'invalid revision' })
    }
    expect(mocks.printRevisionBytesResult).not.toHaveBeenCalled()
  })

  it('propagates a print failure as a structured error instead of empty content', async () => {
    mocks.printRevisionBytesResult.mockResolvedValue({
      bytes: Buffer.alloc(0),
      error: 'p4 print failed (exit 1)',
    })

    const result = await mocks.handlers.get('perforce.swarm.getFileContentBytes')?.({
      depotFile: '//depot/x.xlsx',
      revision: '@=900',
    })

    expect(result).toEqual({ content: '', error: 'p4 print failed (exit 1)' })
  })

  it('propagates a text print failure as a structured error', async () => {
    mocks.printRevisionResult.mockResolvedValue({
      content: '',
      error: 'p4 print failed (exit 1)',
    })

    const result = await mocks.handlers.get('perforce.swarm.getFileContent')?.({
      depotFile: '//depot/a.txt',
      revision: '#3',
    })

    expect(result).toEqual({ content: '', error: 'p4 print failed (exit 1)' })
  })

  it('returns a structured error when there is no active Perforce client', async () => {
    mocks.handlers.clear()
    registerSwarmCommands({ active: undefined } as never, logger)

    const bytesResult = await mocks.handlers.get('perforce.swarm.getFileContentBytes')?.({
      depotFile: '//depot/x.xlsx',
      revision: '@=900',
    })
    const textResult = await mocks.handlers.get('perforce.swarm.getFileContent')?.({
      depotFile: '//depot/a.txt',
      revision: '#3',
    })

    expect(bytesResult).toEqual({ content: '', error: 'no active Perforce client' })
    expect(textResult).toEqual({ content: '', error: 'no active Perforce client' })
    expect(mocks.printRevisionResult).not.toHaveBeenCalled()
    expect(mocks.printRevisionBytesResult).not.toHaveBeenCalled()
  })

  it('a genuinely empty revision comes back with content and NO error key', async () => {
    mocks.printRevisionResult.mockResolvedValue({ content: '' })
    mocks.printRevisionBytesResult.mockResolvedValue({ bytes: Buffer.alloc(0) })

    const textResult = (await mocks.handlers.get('perforce.swarm.getFileContent')?.({
      depotFile: '//depot/empty.txt',
      revision: '#1',
    })) as Record<string, unknown>
    const bytesResult = (await mocks.handlers.get('perforce.swarm.getFileContentBytes')?.({
      depotFile: '//depot/empty.txt',
      revision: '#1',
    })) as Record<string, unknown>

    expect(textResult.content).toBe('')
    expect(textResult).not.toHaveProperty('error')
    expect(bytesResult.content).toBe('')
    expect(bytesResult).not.toHaveProperty('error')
  })

  it('honors maxBytes by classifying binary and oversized revisions', async () => {
    const getContent = (request: Record<string, unknown>) =>
      mocks.handlers.get('perforce.swarm.getFileContent')?.(request)

    mocks.printRevisionForReview.mockResolvedValueOnce({ kind: 'binary' })
    expect(
      await getContent({ depotFile: '//depot/a.bin', revision: '#3', maxBytes: 1024 }),
    ).toEqual({
      content: '',
      binary: true,
    })
    expect(mocks.printRevisionForReview).toHaveBeenCalledWith('//depot/a.bin#3', 1024)

    mocks.printRevisionForReview.mockResolvedValueOnce({ kind: 'too-large' })
    expect(
      await getContent({ depotFile: '//depot/huge.txt', revision: '#3', maxBytes: 1024 }),
    ).toEqual({ content: '', tooLarge: true })

    mocks.printRevisionForReview.mockResolvedValueOnce({ kind: 'text', text: 'hello' })
    expect(
      await getContent({ depotFile: '//depot/a.txt', revision: '#3', maxBytes: 1024 }),
    ).toEqual({ content: 'hello' })
    expect(mocks.printRevisionResult).not.toHaveBeenCalled()

    mocks.printRevisionResult.mockResolvedValue({ content: 'cached' })
    expect(await getContent({ depotFile: '//depot/a.txt', revision: '#3' })).toEqual({
      content: 'cached',
    })
    expect(mocks.printRevisionResult).toHaveBeenCalledWith('//depot/a.txt#3', false)
  })

  it('describeVersion distinguishes failed/empty describes and missing clients', async () => {
    mocks.describeChangeFiles.mockResolvedValueOnce(null)
    expect(
      await mocks.handlers.get('perforce.swarm.describeVersion')?.({ change: '900' }),
    ).toBeNull()

    mocks.describeChangeFiles.mockResolvedValueOnce([])
    expect(await mocks.handlers.get('perforce.swarm.describeVersion')?.({ change: '900' })).toEqual(
      [],
    )

    mocks.describeChangeFiles.mockClear()
    mocks.handlers.clear()
    registerSwarmCommands({ active: undefined } as never, logger)
    expect(
      await mocks.handlers.get('perforce.swarm.describeVersion')?.({ change: '900' }),
    ).toBeNull()
    expect(mocks.describeChangeFiles).not.toHaveBeenCalled()
  })
})

// Repro for "后台时新 review 零通知": the notification poller drives `dashboard`
// on a timer. Poll-driven failures must settle IMMEDIATELY and silently:
// - a MODAL "Login?" confirm (the old 401 path) only settles on a user click,
//   impossible in the background — the renderer's serialized refresh() latch
//   stayed true forever and no later tick ever ran;
// - an error toast per failed tick is pure noise for a background poller;
// - a swallowed EMPTY dashboard fallback reads as "zero reviews", wiping the
//   renderer's notified baseline so the next healthy tick re-fires every review
//   as "new". dashboard therefore rethrows: the renderer's poll catch is quiet.
describe('registerSwarmCommands dashboard failures (poll-driven, silent)', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    mocks.dashboard.mockReset()
    mocks.showErrorMessage.mockReset()
    logger.warn.mockClear()
    logger.error.mockClear()

    registerSwarmCommands(
      {
        active: { user: 'devuser', p4Service: {} },
      } as never,
      logger,
    )
  })

  it('rethrows a 401 without ever opening the modal auth prompt', async () => {
    mocks.dashboard.mockRejectedValue(
      new SwarmError(SwarmErrorCode.Unauthorized, 'Swarm unauthorized (401)', 401),
    )

    // Race against a timeout so the pre-fix behavior (awaiting the modal forever)
    // fails deterministically instead of hanging the test run.
    const dashboardPromise = mocks.handlers.get('perforce.swarm.dashboard')?.({
      force: true,
    }) as Promise<unknown>
    const result = (await Promise.race([
      dashboardPromise.then(
        () => 'resolved',
        (e: unknown) => e,
      ),
      new Promise((_, reject) => setTimeout(() => reject(new Error('hung on modal')), 2000)),
    ])) as unknown

    expect(result).not.toBeInstanceOf(SwarmError)
    expect((result as { name: unknown }).name).toBe(EXPECTED_COMMAND_FAILURE_NAME)
    expect((result as { code: unknown }).code).toBe(SwarmErrorCode.Unauthorized)
    expect(mocks.showErrorMessage).not.toHaveBeenCalled()
    // A 401 means the cached ticket died mid-TTL — the client must drop it so
    // the next request re-probes p4 instead of replaying the corpse.
    expect(mocks.invalidateCredential).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith(
      'cmd',
      'dashboard: unauthorized → skipping (poll-driven, silent)',
    )
  })

  it('rethrows a network/timeout failure without an error toast or empty fallback', async () => {
    mocks.dashboard.mockRejectedValue(
      new SwarmError(SwarmErrorCode.Network, 'timed out after 30000ms: GET /reviews'),
    )

    const promise = mocks.handlers.get('perforce.swarm.dashboard')?.({
      force: true,
    }) as Promise<unknown>
    const rejection = (await promise.then(
      () => undefined,
      (e: unknown) => e as Error & { code?: unknown },
    )) as (Error & { code?: unknown }) | undefined

    expect(rejection?.name).toBe(EXPECTED_COMMAND_FAILURE_NAME)
    expect(rejection?.code).toBe(SwarmErrorCode.Network)
    expect(rejection?.message).toBe('timed out after 30000ms: GET /reviews')
    expect(mocks.showErrorMessage).not.toHaveBeenCalled()
    // Silent failures must stay below error level: an error-level command log
    // auto-reveals the Output panel in the renderer.
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith('cmd', expect.stringContaining('dashboard: failed in'))
  })
})

// A freshly-installed workspace has no swarm.url (default ""), so readSwarmConfig
// returns undefined and both the guard() fallback and ping's "not configured"
// warning fire. Unreachable while the shared mock always returned a non-empty URL.
describe('registerSwarmCommands when swarm.url is empty (not configured)', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    mocks.dashboard.mockReset()
    mocks.showErrorMessage.mockReset()
    logger.warn.mockClear()
    vi.mocked(window.showWarningMessage).mockClear()
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn(async (key: string, fallback: unknown) => (key === 'swarm.url' ? '' : fallback)),
    } as never)
    registerSwarmCommands({ active: { user: 'devuser', p4Service: {} } } as never, logger)
  })

  afterEach(() => {
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn(async (key: string, fallback: unknown) =>
        key === 'swarm.url' ? 'https://swarm.example.com/' : fallback,
      ),
    } as never)
  })

  it('returns the guard fallback for review operations instead of building a client', async () => {
    const result = await mocks.handlers.get('perforce.swarm.listReviews')?.({})
    expect(result).toEqual({ reviews: [], lastSeen: null })
    expect(logger.warn).toHaveBeenCalledWith('cmd', expect.stringContaining('not configured'))
  })

  it('ping warns that Swarm is not configured and reports ok:false', async () => {
    const result = await mocks.handlers.get('perforce.swarm.ping')?.()
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('Swarm is not configured'),
    )
    expect(result).toEqual({ ok: false, count: 0 })
  })
})

// The renderer pushes the full polling snapshot ({enabled, pollIntervalSeconds,
// configured}) because the host has no config-change event. The host-side
// configured cache feeds the poller's SYNCHRONOUS per-tick read (a tick path
// awaiting a renderer RPC is the 2026-08 silent-stall class), and the interval
// conversion stays host-side so UNIVERSE_SWARM_POLL_INTERVAL_MS keeps winning.
describe('registerSwarmCommands setBackgroundPoll payload', () => {
  const tickCalls = () =>
    vi.mocked(commands.executeCommand).mock.calls.filter((c) => c[0] === '_workbench.swarmPollTick')

  beforeEach(async () => {
    vi.useFakeTimers()
    mocks.handlers.clear()
    vi.mocked(commands.executeCommand).mockClear()

    registerSwarmCommands(
      {
        active: { user: 'devuser', p4Service: {} },
      } as never,
      logger,
    )
    // Let the activation fallback finish (mocked config reads resolve with their
    // defaults: pollInterval 0, backgroundPoll disabled, Swarm configured).
    await vi.advanceTimersByTimeAsync(0)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it('starts the driver with the pushed interval (raw seconds → host-side ms)', async () => {
    mocks.handlers.get('perforce.swarm.setBackgroundPoll')?.({
      enabled: true,
      pollIntervalSeconds: 30,
      configured: true,
    })

    expect(tickCalls().length).toBe(1) // immediate tick on start
    await vi.advanceTimersByTimeAsync(30_000)
    expect(tickCalls().length).toBe(2)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(tickCalls().length).toBe(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(tickCalls().length).toBe(3)
  })

  it('skips ticks after the renderer reports configured: false', async () => {
    mocks.handlers.get('perforce.swarm.setBackgroundPoll')?.({
      enabled: true,
      pollIntervalSeconds: 10,
      configured: false,
    })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(tickCalls().length).toBe(0)
  })

  it('lets UNIVERSE_SWARM_POLL_INTERVAL_MS override the pushed seconds (e2e)', async () => {
    vi.stubEnv('UNIVERSE_SWARM_POLL_INTERVAL_MS', '1000')
    mocks.handlers.get('perforce.swarm.setBackgroundPoll')?.({
      enabled: true,
      pollIntervalSeconds: 30,
      configured: true,
    })

    expect(tickCalls().length).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(tickCalls().length).toBe(2)
  })
})

// Regression: Swarm's availability is host-owned state that no config event used
// to invalidate — it is re-checked on activation, workspace switch and the manual
// `refreshStatus` command only. Switching Swarm off therefore left "N reviews need
// my attention" on screen and kept "Request New Swarm Review…" as the default
// commit-bar action: background polling is off by default, so no tick came along
// to re-check availability.
describe('registerSwarmCommands status bar availability vs config', () => {
  const configValues: Record<string, unknown> = {}

  const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  const fireConfigChange = (key: string): void => {
    for (const listener of [...mocks.configListeners]) {
      listener({ affectsConfiguration: (k: string) => k === key })
    }
  }

  beforeEach(async () => {
    mocks.handlers.clear()
    mocks.configListeners.clear()
    delete configValues['swarm.url']
    delete configValues['swarm.enabled']
    mocks.statusItem.show.mockClear()
    mocks.statusItem.hide.mockClear()
    mocks.clientSetSwarmAvailable.mockClear()
    mocks.clientRefresh.mockClear()
    vi.mocked(workspace.getConfiguration).mockImplementation((() => ({
      get: vi.fn(async (key: string, fallback: unknown) => {
        if (key === 'swarm.url') return configValues['swarm.url'] ?? 'https://swarm.example.com/'
        if (key === 'swarm.enabled') return configValues['swarm.enabled'] ?? fallback
        return fallback
      }),
    })) as never)

    registerSwarmCommands(
      {
        active: {
          user: 'devuser',
          p4Service: {},
          setSwarmAvailable: mocks.clientSetSwarmAvailable,
          refresh: mocks.clientRefresh,
        },
      } as never,
      logger,
    )
    await flushMicrotasks()
  })

  afterEach(() => {
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn(async (key: string, fallback: unknown) =>
        key === 'swarm.url' ? 'https://swarm.example.com/' : fallback,
      ),
    } as never)
  })

  it('hides the status bar item when perforce.swarm.enabled is switched off', async () => {
    expect(mocks.statusItem.show).toHaveBeenCalled()

    configValues['swarm.enabled'] = false
    fireConfigChange('perforce.swarm.enabled')
    await flushMicrotasks()

    expect(mocks.statusItem.hide).toHaveBeenCalled()
  })

  it('shows the status bar item again when the switch comes back on', async () => {
    configValues['swarm.enabled'] = false
    fireConfigChange('perforce.swarm.enabled')
    await flushMicrotasks()
    mocks.statusItem.show.mockClear()

    configValues['swarm.enabled'] = true
    fireConfigChange('perforce.swarm.enabled')
    await flushMicrotasks()

    expect(mocks.statusItem.show).toHaveBeenCalled()
  })

  // Same verdict, second consumer: the default changelist's commit bar only
  // offers "Request New Swarm Review…" while Swarm is available, and
  // setSwarmAvailable needs a refresh to re-render those actions.
  it('flips the commit-bar Swarm action with the same verdict', async () => {
    configValues['swarm.enabled'] = false
    fireConfigChange('perforce.swarm.enabled')
    await flushMicrotasks()

    expect(mocks.clientSetSwarmAvailable).toHaveBeenCalledWith(false)
    expect(mocks.clientRefresh).toHaveBeenCalled()
  })

  // The verdict guard: perforce.swarm.url fires per keystroke in the settings UI,
  // and an unguarded refresh would run swarm()'s signature diff every character —
  // disposing and rebuilding the SwarmClient, which drops its credential and list
  // caches. Each rebuild surfaces as a dispose on the previous instance.
  it('does not rebuild the SwarmClient on every URL keystroke', async () => {
    mocks.clientDispose.mockClear()

    configValues['swarm.url'] = 'https://swarm.example.com/a'
    fireConfigChange('perforce.swarm.url')
    await flushMicrotasks()
    configValues['swarm.url'] = 'https://swarm.example.com/ab'
    fireConfigChange('perforce.swarm.url')
    await flushMicrotasks()

    // Configured from startup on, so no keystroke is a verdict flip and none of
    // them reaches swarm() — the startup read seeds the verdict instead of
    // leaving the undefined sentinel that would make the first one look like one.
    expect(mocks.clientDispose).toHaveBeenCalledTimes(0)
  })
})

describe('registerSwarmCommands chat-context provider', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    mocks.registerChatContextProvider.mockClear()
    mocks.dashboard.mockReset()
    mocks.showQuickPick.mockClear()
    vi.mocked(window.showInformationMessage).mockClear()
    registerSwarmCommands({ active: { user: 'devuser', p4Service: {} } } as never, logger)
  })

  function provider(): {
    label: string
    keywords: readonly string[]
    resolve(query: string): Promise<unknown>
  } {
    const call = mocks.registerChatContextProvider.mock.calls.at(-1)
    expect(call).toBeDefined()
    return (call as unknown as [never])[0]
  }

  it('registers a `#` entry that picks from the dashboard, needs-me-action first', async () => {
    mocks.dashboard.mockResolvedValue({
      needsAction: [{ id: '1001', description: 'Fix the renderer', stateLabel: 'Needs Review' }],
      // 1001 is authored by me too: the two groups overlap by design, and the
      // picker must not show it twice.
      authored: [
        { id: '1001', description: 'Fix the renderer', stateLabel: 'Needs Review' },
        { id: '1002', description: '', stateLabel: 'Approved' },
      ],
      participating: [],
    })

    const entry = provider()
    expect(entry.label).toBe('Swarm Review…')
    expect(entry.keywords).toContain('swarm')

    const resolved = (await entry.resolve('')) as { label: string; text: string }
    // Same window + author set the sidebar groups use, so the two agree.
    expect(mocks.dashboard).toHaveBeenCalledWith({ windowDays: 7 })
    const rows = (await mocks.showQuickPick.mock.calls.at(-1)?.[0]) as readonly { label: string }[]
    expect(rows.map((r) => r.label)).toEqual(['#1001 · Needs Review', '#1002 · Approved'])
    // The picked row's payload — not the row label — is what reaches the input.
    expect(resolved).toEqual({
      label: 'Swarm review 1001',
      text: 'Swarm review 1001 "Fix the renderer": Needs Review — https://swarm.example.com/reviews/1001',
    })
  })

  it('dismisses the empty picker and reports it instead of leaving it hanging', async () => {
    mocks.dashboard.mockResolvedValue({ needsAction: [], authored: [], participating: [] })
    expect(await provider().resolve('')).toBeUndefined()
    // The picker opens first (a busy one, while the query runs) — with nothing
    // to show it has to be told to close, and the notice is what tells the user.
    expect(mocks.showQuickPick).toHaveBeenCalledTimes(1)
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1)
  })

  it('opens the picker before the dashboard round trip, not after it', async () => {
    let release: (value: unknown) => void = () => undefined
    mocks.dashboard.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )

    const pending = provider().resolve('')
    for (let i = 0; i < 20; i++) await Promise.resolve()

    // The list is still in flight — the picker must already be up, showing its
    // progress bar over the network wait. Awaiting the dashboard first is the
    // silent-pause bug this whole flow exists to avoid.
    expect(mocks.showQuickPick).toHaveBeenCalledTimes(1)
    expect(mocks.dashboard).toHaveBeenCalledTimes(1)

    release({ needsAction: [], authored: [], participating: [] })
    expect(await pending).toBeUndefined()
  })

  it('stays quiet when the picker is dismissed while the list is still loading', async () => {
    let release: (value: unknown) => void = () => undefined
    mocks.dashboard.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    // Esc without waiting: the caller gets undefined, and must not then be told
    // "no review to add" about a list they never saw.
    mocks.showQuickPick.mockResolvedValueOnce(undefined)

    const pending = provider().resolve('')
    for (let i = 0; i < 20; i++) await Promise.resolve()
    release({ needsAction: [], authored: [], participating: [] })

    expect(await pending).toBeUndefined()
    expect(window.showInformationMessage).not.toHaveBeenCalled()
  })

  it('tells the user Swarm is unconfigured without flashing a picker', async () => {
    const saved = workspace.getConfiguration
    ;(workspace.getConfiguration as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      get: vi.fn(async (_key: string, fallback: unknown) => (fallback === true ? false : fallback)),
    })
    try {
      expect(await provider().resolve('')).toBeUndefined()
      expect(mocks.showQuickPick).not.toHaveBeenCalled()
      expect(window.showInformationMessage).toHaveBeenCalledTimes(1)
    } finally {
      ;(workspace.getConfiguration as unknown as ReturnType<typeof vi.fn>).mockImplementation(
        saved as never,
      )
    }
  })
})
