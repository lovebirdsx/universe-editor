/*---------------------------------------------------------------------------------------------
 *  Tests for LspClient's readiness state machine. "Ready" tracks tsserver's
 *  project load (reported via `$/progress`, title "Initializing JS/TS…"), not the
 *  near-instant `initialize` handshake — otherwise the indicator flashes by.
 *
 *  The constructor doesn't spawn (only `_ready`/`_start` do), so we can construct
 *  a client and drive the private progress handler / grace timer directly,
 *  observing state through the public `onDidChangeState`.
 *--------------------------------------------------------------------------------------------*/

import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { URI } from 'vscode-uri'
import {
  LspClient,
  type HostDocument,
  type LspServerState,
  type PublishDiagnosticsEvent,
} from '../lspClient.js'

interface ProgressValue {
  kind: 'begin' | 'report' | 'end'
  title?: string
}

/** Reach into the private progress plumbing the state machine is built on. */
interface Internals {
  _onProgress(params: { token: number | string; value: ProgressValue }): void
  _armReadyGrace(): void
  _awaitingProjectLoad: boolean
}

function makeClient(): { client: LspClient; internals: Internals; states: LspServerState[] } {
  const client = new LspClient(
    { kind: 'tsls', cli: 'cli', tsserver: 'tsserver', version: '5.0.0' },
    '/ws',
    () => {},
  )
  const states: LspServerState[] = []
  client.onDidChangeState((s) => states.push(s))
  return { client, internals: client as unknown as Internals, states }
}

const begin = (token: number | string, title = 'Initializing JS/TS language features…') => ({
  token,
  value: { kind: 'begin' as const, title },
})
const end = (token: number | string) => ({ token, value: { kind: 'end' as const } })

describe('LspClient readiness state machine', () => {
  it('starts in the starting state', () => {
    const { client } = makeClient()
    expect(client.state).toBe('starting')
  })

  it('goes ready only when the loading project finishes', () => {
    const { client, internals, states } = makeClient()
    internals._onProgress(begin(1))
    expect(client.state).toBe('starting')
    internals._onProgress(end(1))
    expect(client.state).toBe('ready')
    expect(states).toEqual(['ready']) // was already 'starting'; only the transition fires
  })

  it('stays starting until every concurrent project load finishes (monorepo)', () => {
    const { client, internals } = makeClient()
    internals._onProgress(begin(1))
    internals._onProgress(begin(2))
    internals._onProgress(end(1))
    expect(client.state).toBe('starting') // token 2 still loading
    internals._onProgress(end(2))
    expect(client.state).toBe('ready')
  })

  it('ignores unrelated workDoneProgress (e.g. go-to-source-definition)', () => {
    const { client, internals } = makeClient()
    internals._onProgress(begin(9, 'Finding source definitions'))
    internals._onProgress(end(9))
    // Never entered project-load tracking, so no ready transition from this.
    expect(client.state).toBe('starting')
  })

  it('re-enters starting when a new project load begins after ready', () => {
    const { client, internals, states } = makeClient()
    internals._onProgress(begin(1))
    internals._onProgress(end(1))
    expect(client.state).toBe('ready')
    internals._onProgress(begin(2))
    expect(client.state).toBe('starting')
    expect(states).toEqual(['ready', 'starting'])
  })

  describe('grace timer', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('settles to ready if no project load begins within the grace window', () => {
      const { client, internals } = makeClient()
      internals._awaitingProjectLoad = true
      internals._armReadyGrace()
      expect(client.state).toBe('starting')
      vi.advanceTimersByTime(2_000)
      expect(client.state).toBe('ready')
    })

    it('does not settle early when a project load has already begun', () => {
      const { client, internals } = makeClient()
      internals._awaitingProjectLoad = true
      internals._armReadyGrace()
      internals._onProgress(begin(1)) // cancels the grace timer, clears awaiting
      vi.advanceTimersByTime(2_000)
      expect(client.state).toBe('starting') // still loading; grace must not force ready
      internals._onProgress(end(1))
      expect(client.state).toBe('ready')
    })
  })
})

/** Stub the connection plumbing so document-sync dedupe is testable without a
 *  real spawn: `_ready` resolves to a token, `_notify` records the wire calls. */
interface SyncInternals {
  _ready(): Promise<unknown>
  _notify(conn: unknown, method: string, params: unknown): void
  _sendOpen(conn: unknown, uri: string, doc: unknown): void
  _generation: number
  _open: Map<string, unknown>
}

interface LiveDocument extends HostDocument {
  setText(text: string): void
}

function liveDoc(text: string, version = 1, languageId = 'typescript'): LiveDocument {
  let currentText = text
  let currentVersion = version
  return {
    languageId,
    get version() {
      return currentVersion
    },
    getText: () => currentText,
    setText(next) {
      currentText = next
      currentVersion += 1
    },
  }
}

function makeSyncClient() {
  const client = new LspClient(
    { kind: 'tsls', cli: 'cli', tsserver: 'tsserver', version: '5.0.0' },
    '/ws',
    () => {},
  )
  const internals = client as unknown as SyncInternals
  const sent: Array<{ method: string; params: unknown }> = []
  internals._ready = async () => ({})
  internals._notify = (_conn, method, params) => sent.push({ method, params })
  internals._generation = 1
  return { client, internals, sent }
}

describe('LspClient document sync versioning', () => {
  const uri = 'file:///ws/big.d.ts'

  it('sends the full text once for duplicate didOpen calls on the same host document', async () => {
    const { client, sent } = makeSyncClient()
    const doc = liveDoc('text')
    await Promise.all([client.didOpen(uri, doc), client.didOpen(uri, doc)])
    expect(sent.filter((s) => s.method === 'textDocument/didOpen')).toHaveLength(1)
  })

  it('skips the send when a start replay already delivered the same host incarnation', async () => {
    const { client, internals, sent } = makeSyncClient()
    const doc = liveDoc('text')
    internals._ready = async () => {
      // Simulate _start's replay racing this didOpen: it already sent this
      // exact host incarnation on the new connection generation.
      const open = internals._open.get(uri) as {
        sentGeneration: number
        sentHostDoc: HostDocument | undefined
        sentLanguageId: string
        hostVersion: number
      }
      open.sentGeneration = internals._generation
      open.sentHostDoc = doc
      open.sentLanguageId = doc.languageId
      open.hostVersion = doc.version
      return {}
    }
    await client.didOpen(uri, doc)
    expect(sent).toHaveLength(0)
  })

  it('pin then real open always reconciles the new incarnation, even at the same version', async () => {
    const { client, sent } = makeSyncClient()
    await client.pinProject(uri, 'typescript', 'pinned text')
    expect(sent.filter((s) => s.method === 'textDocument/didOpen')).toHaveLength(1)

    const first = liveDoc('first real open', 1)
    await client.didOpen(uri, first)
    expect(sent.map((s) => s.method)).toEqual(['textDocument/didOpen', 'textDocument/didChange'])
    expect(sent[1]?.params).toMatchObject({
      textDocument: { uri },
      contentChanges: [{ text: 'first real open' }],
    })

    const second = liveDoc('second open', 1)
    await client.didOpen(uri, second)
    expect(sent.map((s) => s.method)).toEqual([
      'textDocument/didOpen',
      'textDocument/didChange',
      'textDocument/didChange',
    ])
    expect(sent[2]?.params).toMatchObject({ contentChanges: [{ text: 'second open' }] })
    // Wire versions stay strictly increasing across host version resets.
    const versions = sent
      .filter((s) => s.method === 'textDocument/didChange')
      .map((s) => (s.params as { textDocument: { version: number } }).textDocument.version)
    expect(versions[0]!).toBeLessThan(versions[1]!)
  })

  it('reopening a keep-alive pin after an external edit sends full text and keeps later edits', async () => {
    const { client, internals, sent } = makeSyncClient()
    client.setProjects(['/ws/tsconfig.json'])

    const before = liveDoc('old line 1\nold line 2', 7)
    await client.didOpen(uri, before)
    before.setText('old line 1\nedited line 2')
    await client.didChange(uri, before, [{ text: 'edited line 2' }])
    await client.didClose(uri, before) // last open → keep-alive pin
    expect(internals._open.has(uri)).toBe(true)

    // External tool rewrote the file while closed; reopening creates a fresh
    // model whose version is 1 again.
    const reopened = liveDoc('new line 1\nnew line 2\nnew line 3', 1)
    await client.didOpen(uri, reopened)
    const lastChange = sent.at(-1)
    expect(lastChange?.method).toBe('textDocument/didChange')
    expect(lastChange?.params).toMatchObject({
      contentChanges: [{ text: 'new line 1\nnew line 2\nnew line 3' }],
    })

    reopened.setText('new line 1 edited\nnew line 2\nnew line 3')
    await client.didChange(uri, reopened, [{ text: 'new line 1 edited' }])
    const afterEdit = sent.at(-1)
    expect(afterEdit?.method).toBe('textDocument/didChange')
    expect(afterEdit?.params).toMatchObject({
      contentChanges: [{ text: 'new line 1 edited' }],
    })
    const versions = sent
      .filter((s) => s.method === 'textDocument/didChange')
      .map((s) => (s.params as { textDocument: { version: number } }).textDocument.version)
    expect(versions).toEqual([...versions].sort((a, b) => a - b))
    expect(new Set(versions).size).toBe(versions.length)
  })

  it('ignores late change/close events from a closed host incarnation', async () => {
    const { client, internals, sent } = makeSyncClient()
    client.setProjects(['/ws/tsconfig.json'])
    const oldDoc = liveDoc('old', 1)
    await client.didOpen(uri, oldDoc)
    await client.didClose(uri, oldDoc) // pinned

    const count = sent.length
    oldDoc.setText('late edit')
    await client.didChange(uri, oldDoc, [{ text: 'late edit' }])
    await client.didClose(uri, oldDoc)
    expect(sent).toHaveLength(count)
    expect(internals._open.has(uri)).toBe(true)
  })

  it('replays a pinned document from its close snapshot, not a disposed host view', async () => {
    const { client, internals, sent } = makeSyncClient()
    client.setProjects(['/ws/tsconfig.json'])
    const doc = liveDoc('pinned text', 2)
    await client.didOpen(uri, doc)
    await client.didClose(uri, doc)
    doc.setText('mutated after close')

    internals._generation += 1
    internals._sendOpen({}, uri, internals._open.get(uri))
    const opened = sent.at(-1)
    expect(opened?.method).toBe('textDocument/didOpen')
    expect(opened?.params).toMatchObject({
      textDocument: { uri, text: 'pinned text' },
    })
  })

  it('real open then pin: the pin does not resend', async () => {
    const { client, sent } = makeSyncClient()
    const doc = liveDoc('text')
    await client.didOpen(uri, doc)
    await client.pinProject(uri, 'typescript', 'stale snapshot')
    expect(sent.filter((s) => s.method === 'textDocument/didOpen')).toHaveLength(1)
  })
})

describe('LspClient OOM detection', () => {
  interface OomInternals {
    _proc: unknown
    _stderrTail: string[]
    _restartTimestamps: number[]
    _maxTsServerMemoryMb: number
    _onProcGone(proc: unknown, reason: string): void
  }

  function makeCrashedClient(stderrLines: string[]) {
    const client = new LspClient(
      { kind: 'tsls', cli: 'cli', tsserver: 'tsserver', version: '5.0.0' },
      '/ws',
      () => {},
    )
    const internals = client as unknown as OomInternals
    const proc = {}
    internals._proc = proc
    internals._stderrTail.push(...stderrLines)
    // Saturate the restart window so _onProcGone settles to error instead of
    // spawning a real process from the unit test.
    internals._restartTimestamps.push(Date.now(), Date.now(), Date.now(), Date.now(), Date.now())
    const oomEvents: number[] = []
    client.onServerOOM((mb) => oomEvents.push(mb))
    return { internals, proc, oomEvents }
  }

  it('fires onServerOOM once when stderr carries the exit-134 signature', () => {
    const { internals, proc, oomEvents } = makeCrashedClient([
      'Error: tsserver process has exited (exit code: 134, signal: null). Stopping the server.',
    ])
    internals._maxTsServerMemoryMb = 3072
    internals._proc = proc
    internals._onProcGone(proc, 'exit code=1 signal=null')
    expect(oomEvents).toEqual([3072])
    // Second crash with the same signature: notify only once.
    internals._proc = proc
    internals._onProcGone(proc, 'exit code=1 signal=null')
    expect(oomEvents).toEqual([3072])
  })

  it('stays quiet for a non-OOM crash', () => {
    const { internals, proc, oomEvents } = makeCrashedClient(['some unrelated stack line'])
    internals._onProcGone(proc, 'exit code=1 signal=null')
    expect(oomEvents).toEqual([])
  })
})

/** Pull-diagnostics plumbing: the timers are constructor-injected, the
 *  connection is stood up by hand (no real server needed). */
interface PullInternals {
  _pullDiagnostics: boolean
  _conn: unknown
  _connGeneration: number
  _open: Map<string, { hostDoc: { readonly version: number } }>
  _schedulePull(uri: string): void
  _cancelPull(uri: string): void
}

function fakeTimers(): {
  timers: { set: typeof setTimeout; clear: typeof clearTimeout }
  pending: () => number
  runAll: () => void
} {
  let next = 0
  const pending = new Map<number, () => void>()
  const set = ((fn: () => void) => {
    const handle = ++next
    pending.set(handle, fn)
    return handle
  }) as unknown as typeof setTimeout
  const clear = ((handle: number) => {
    pending.delete(handle)
  }) as unknown as typeof clearTimeout
  return {
    timers: { set, clear },
    pending: () => pending.size,
    runAll: () => {
      for (const fn of [...pending.values()]) fn()
    },
  }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('LspClient pull diagnostics (LSP 3.17, e.g. tsgo)', () => {
  const URI = 'file:///ws/a.ts'
  const diagnostic = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
    message: 'boom',
    severity: 1,
  }

  function makePullClient(sendRequest: (method: string) => unknown): {
    internals: PullInternals
    events: PublishDiagnosticsEvent[]
    timers: ReturnType<typeof fakeTimers>
  } {
    const events: PublishDiagnosticsEvent[] = []
    const timers = fakeTimers()
    const client = new LspClient(
      { kind: 'native', binary: '/bin/tsgo', version: '7.0.0-dev' },
      '/ws',
      (e) => events.push(e),
      { timers: timers.timers },
    )
    const internals = client as unknown as PullInternals
    internals._pullDiagnostics = true
    internals._conn = { sendRequest }
    internals._open.set(URI, {
      hostDoc: { version: 3 },
    } as never)
    return { internals, events, timers }
  }

  it('pulls after the debounce and reports through the push channel', async () => {
    const sendRequest = vi.fn(async () => ({ kind: 'full', items: [diagnostic] }))
    const { internals, events, timers } = makePullClient(sendRequest)
    internals._schedulePull(URI)
    expect(events).toEqual([]) // debounced, not immediate
    timers.runAll()
    await flush()
    expect(sendRequest).toHaveBeenCalledWith('textDocument/diagnostic', {
      textDocument: { uri: URI },
    })
    expect(events).toEqual([{ uri: URI, version: 3, diagnostics: [diagnostic] }])
  })

  it('coalesces rapid reschedules into one pull', async () => {
    const sendRequest = vi.fn(async () => ({ kind: 'full', items: [] }))
    const { internals, timers } = makePullClient(sendRequest)
    internals._schedulePull(URI)
    internals._schedulePull(URI)
    internals._schedulePull(URI)
    expect(timers.pending()).toBe(1)
    timers.runAll()
    await flush()
    expect(sendRequest).toHaveBeenCalledTimes(1)
  })

  it('drops a report that lands after the connection was replaced (restart)', async () => {
    let resolveRequest: ((v: unknown) => void) | undefined
    const sendRequest = vi.fn(
      () => new Promise((resolve) => (resolveRequest = resolve as (v: unknown) => void)),
    )
    const { internals, events, timers } = makePullClient(sendRequest)
    internals._schedulePull(URI)
    timers.runAll()
    internals._connGeneration++ // what _clearConnection does on restart
    resolveRequest?.({ kind: 'full', items: [diagnostic] })
    await flush()
    expect(events).toEqual([])
  })

  it('does not schedule while pull mode is off (push servers)', async () => {
    const sendRequest = vi.fn(async () => ({ kind: 'full', items: [diagnostic] }))
    const { internals, timers } = makePullClient(sendRequest)
    internals._pullDiagnostics = false
    internals._schedulePull(URI)
    expect(timers.pending()).toBe(0)
    timers.runAll()
    await flush()
    expect(sendRequest).not.toHaveBeenCalled()
  })

  it('cancelPull stops a pending pull (didClose)', async () => {
    const sendRequest = vi.fn(async () => ({ kind: 'full', items: [diagnostic] }))
    const { internals, timers } = makePullClient(sendRequest)
    internals._schedulePull(URI)
    internals._cancelPull(URI)
    expect(timers.pending()).toBe(0)
  })
})

/** Project attribution + the keep-alive pin: `setProjects` feeds a longest-
 *  directory-prefix heuristic that logs which tsconfig a file belongs to, and
 *  `didClose` of a project's last open file pins it (instead of closing) so a
 *  crash restart replays the project back to life. */
interface AttrInternals {
  _ready(): Promise<unknown>
  _notify(conn: unknown, method: string, params: unknown): void
  _generation: number
  _open: Map<string, unknown>
  _pinnedUris: Set<string>
  _proc: unknown
  _restartTimestamps: number[]
  _stderrTail: string[]
  _onProcGone(proc: unknown, reason: string): void
}

describe('LspClient project attribution & keep-alive pin', () => {
  interface LogLine {
    level: 'error' | 'info' | 'verbose'
    message: string
  }

  function makeAttrClient() {
    const logs: LogLine[] = []
    const client = new LspClient(
      { kind: 'tsls', cli: 'cli', tsserver: 'tsserver', version: '5.0.0' },
      '/ws',
      () => {},
      {
        logger: {
          error: (message) => logs.push({ level: 'error', message }),
          info: (message) => logs.push({ level: 'info', message }),
          verbose: (message) => logs.push({ level: 'verbose', message }),
        },
      },
    )
    const internals = client as unknown as AttrInternals
    const sent: Array<{ method: string; params: unknown }> = []
    internals._ready = async () => ({})
    internals._notify = (_conn, method, params) => sent.push({ method, params })
    internals._generation = 1
    return { client, internals, sent, logs }
  }

  const open = (client: LspClient, uri: string, doc: HostDocument = liveDoc('text')) =>
    client.didOpen(uri, doc)
  const closes = (sent: Array<{ method: string }>) =>
    sent.filter((s) => s.method === 'textDocument/didClose')

  it('attributes didOpen to the owning tsconfig (longest directory prefix wins)', async () => {
    const { client, logs } = makeAttrClient()
    client.setProjects(['/ws/tsconfig.json', '/ws/sub/tsconfig.json'])
    await open(client, 'file:///ws/sub/a.ts')
    const line = logs.find((l) => l.message.startsWith('didOpen file:///ws/sub/a.ts'))
    expect(line?.message).toMatch(/project≈sub[\\/]tsconfig\.json/)
    expect(line?.message).toContain('openDocs=1')
  })

  it('marks files outside every tsconfig as inferred', async () => {
    const { client, logs } = makeAttrClient()
    client.setProjects(['/ws/tsconfig.json'])
    await open(client, 'file:///elsewhere/c.ts')
    const line = logs.find((l) => l.message.startsWith('didOpen file:///elsewhere/c.ts'))
    expect(line?.message).toContain('project≈inferred')
  })

  it('pins the last open file of a project instead of sending didClose', async () => {
    const { client, internals, sent, logs } = makeAttrClient()
    client.setProjects(['/ws/tsconfig.json'])
    const docA = liveDoc('text')
    const docB = liveDoc('text')
    await open(client, 'file:///ws/a.ts', docA)
    await open(client, 'file:///ws/b.ts', docB)

    // First close: the project still has b.ts open — a plain didClose.
    await client.didClose('file:///ws/a.ts', docA)
    expect(closes(sent)).toHaveLength(1)
    expect(internals._pinnedUris.has('file:///ws/a.ts')).toBe(false)
    expect(internals._open.has('file:///ws/a.ts')).toBe(false)

    // Last close: no didClose on the wire, the doc stays open as a pin.
    await client.didClose('file:///ws/b.ts', docB)
    expect(closes(sent)).toHaveLength(1)
    expect(internals._pinnedUris.has('file:///ws/b.ts')).toBe(true)
    expect(internals._open.has('file:///ws/b.ts')).toBe(true)
    expect(logs.some((l) => l.message.includes('pinning it to keep the project loaded'))).toBe(true)
  })

  it('does not stack a keep-alive pin when the project already has one (prewarm seed)', async () => {
    const { client, internals, sent } = makeAttrClient()
    client.setProjects(['/ws/tsconfig.json'])
    await client.pinProject('file:///ws/seed.ts', 'typescript', 'seed')
    const docA = liveDoc('text')
    await open(client, 'file:///ws/a.ts', docA)
    await client.didClose('file:///ws/a.ts', docA)
    // The seed already keeps the project resident — a.ts closes normally.
    expect(closes(sent)).toHaveLength(1)
    expect(internals._pinnedUris.has('file:///ws/a.ts')).toBe(false)
    expect(internals._open.has('file:///ws/a.ts')).toBe(false)
  })

  it('reopening a keep-alive-pinned file upgrades it, and closing it again stays pinned', async () => {
    const { client, internals, sent, logs } = makeAttrClient()
    client.setProjects(['/ws/tsconfig.json'])
    const before = liveDoc('before')
    await open(client, 'file:///ws/b.ts', before)
    await client.didClose('file:///ws/b.ts', before) // → pinned
    expect(internals._pinnedUris.has('file:///ws/b.ts')).toBe(true)

    const reopened = liveDoc('after') // new model, version reset to 1
    await open(client, 'file:///ws/b.ts', reopened) // real open upgrades the pin snapshot
    await client.didClose('file:///ws/b.ts', reopened) // still pinned — ignored, no wire traffic
    expect(closes(sent)).toHaveLength(0)
    expect(internals._open.has('file:///ws/b.ts')).toBe(true)
    expect(logs.some((l) => l.level === 'verbose' && l.message.includes('didClose ignored'))).toBe(
      true,
    )
  })

  it('closes a file that belongs to no tracked project normally', async () => {
    const { client, internals, sent, logs } = makeAttrClient()
    client.setProjects(['/ws/tsconfig.json'])
    const docC = liveDoc('text')
    await open(client, 'file:///elsewhere/c.ts', docC)
    await client.didClose('file:///elsewhere/c.ts', docC)
    expect(closes(sent)).toHaveLength(1)
    expect(internals._open.has('file:///elsewhere/c.ts')).toBe(false)
    const line = logs.find((l) => l.message.startsWith('didClose file:///elsewhere/c.ts'))
    expect(line?.message).toContain('project≈inferred')
  })

  it('marks pinned docs and their projects in the crash report', async () => {
    const { client, internals, logs } = makeAttrClient()
    client.setProjects(['/ws/tsconfig.json'])
    await open(client, 'file:///ws/a.ts')
    await client.pinProject('file:///ws/seed.ts', 'typescript', 'seed')
    const proc = {}
    internals._proc = proc
    // Saturate the restart window so the crash settles to error instead of
    // spawning a real process from the unit test.
    internals._restartTimestamps.push(Date.now(), Date.now(), Date.now(), Date.now(), Date.now())
    internals._onProcGone(proc, 'exit code=1 signal=null')
    const crash = logs.find((l) => l.level === 'error' && l.message.includes('server gone'))
    expect(crash?.message).toContain('pinned')
    expect(crash?.message).toMatch(/project≈tsconfig\.json/)
    expect(crash?.message).toContain('file:///ws/a.ts')
  })

  /** The forensics must reach the host's unexpected-error path (and from there
   *  errors.jsonl), not just the output channel — a crash report only a user with
   *  the panel open can see is what made the OOM diagnosis impossible before. */
  describe('crash forensics reach the host reporter', () => {
    const KEY = '__universeReportUnexpectedError__'
    let reported: unknown[]

    beforeEach(() => {
      reported = []
      ;(globalThis as Record<string, unknown>)[KEY] = (e: unknown) => reported.push(e)
    })

    afterEach(() => {
      delete (globalThis as Record<string, unknown>)[KEY]
    })

    function crash(stderr: string[] = []): LogLine[] {
      const { client, internals, logs } = makeAttrClient()
      const proc = {}
      internals._proc = proc
      internals._stderrTail.push(...stderr)
      internals._restartTimestamps.push(Date.now(), Date.now(), Date.now(), Date.now(), Date.now())
      internals._onProcGone(proc, 'exit code=134 signal=null')
      void client
      return logs
    }

    it('reports the server-gone forensics as an Error', () => {
      crash()
      const gone = reported.find(
        (e) => e instanceof Error && e.message.includes('server gone'),
      ) as Error
      expect(gone).toBeInstanceOf(Error)
      expect(gone.message).toContain('stderrTail=')
    })

    it('reports the OOM hint on the out-of-memory signature', () => {
      crash(['<semantic> exit code: 134'])
      const oom = reported.filter((e) => e instanceof Error && /out of memory/.test(e.message))
      expect(oom).toHaveLength(1)
    })

    it('keeps logging to the output channel when no host reporter is installed', () => {
      delete (globalThis as Record<string, unknown>)[KEY]
      const logs = crash()
      expect(logs.some((l) => l.level === 'error' && l.message.includes('server gone'))).toBe(true)
      expect(reported).toHaveLength(0)
    })
  })
})

describe('LspClient _request connection-lost retry', () => {
  interface RequestInternals {
    _request<T>(conn: unknown, method: string, params: unknown, token?: unknown): Promise<T>
    _ready(): Promise<unknown>
    _disposed: boolean
  }

  const connectionLost = (code: number): Error =>
    Object.assign(new Error(`Pending response rejected (code ${code})`), { code })

  function makeRequestClient(readyConn: unknown): { internals: RequestInternals } {
    const client = new LspClient(
      { kind: 'tsls', cli: 'cli', tsserver: 'tsserver', version: '5.0.0' },
      '/ws',
      () => {},
    )
    const internals = client as unknown as RequestInternals
    internals._ready = async () => readyConn
    return { internals }
  }

  it.each([-32097, -32096])(
    'retries once on the restarted connection when code %d loses the request mid-flight',
    async (code) => {
      const ready = { sendRequest: vi.fn(async () => 'real-result') }
      const { internals } = makeRequestClient(ready)
      const dead = {
        sendRequest: vi.fn(async () => {
          throw connectionLost(code)
        }),
      }

      const result = await internals._request(dead, 'textDocument/definition', { uri: 'x' })

      expect(dead.sendRequest).toHaveBeenCalledTimes(1)
      expect(ready.sendRequest).toHaveBeenCalledTimes(1)
      expect(ready.sendRequest).toHaveBeenCalledWith('textDocument/definition', { uri: 'x' })
      expect(result).toBe('real-result')
    },
  )

  it('degrades to Canceled when the retry also loses the connection (no third request)', async () => {
    const ready = {
      sendRequest: vi.fn(async () => {
        throw connectionLost(-32097)
      }),
    }
    const { internals } = makeRequestClient(ready)
    const dead = {
      sendRequest: vi.fn(async () => {
        throw connectionLost(-32097)
      }),
    }

    await expect(
      internals._request(dead, 'textDocument/definition', { uri: 'x' }),
    ).rejects.toMatchObject({ name: 'Canceled', message: 'Canceled' })
    expect(dead.sendRequest).toHaveBeenCalledTimes(1)
    expect(ready.sendRequest).toHaveBeenCalledTimes(1)
  })

  it('does not retry when the client is disposed; throws Canceled', async () => {
    const { internals } = makeRequestClient({})
    internals._disposed = true
    const dead = {
      sendRequest: vi.fn(async () => {
        throw connectionLost(-32097)
      }),
    }

    await expect(
      internals._request(dead, 'textDocument/definition', { uri: 'x' }),
    ).rejects.toMatchObject({ name: 'Canceled', message: 'Canceled' })
    expect(dead.sendRequest).toHaveBeenCalledTimes(1)
  })

  it('rethrows a genuine LSP error unchanged, without retrying', async () => {
    const ready = { sendRequest: vi.fn(async () => 'unused') }
    const { internals } = makeRequestClient(ready)
    const boom = new Error('boom')
    const dead = {
      sendRequest: vi.fn(async () => {
        throw boom
      }),
    }

    await expect(internals._request(dead, 'textDocument/definition', { uri: 'x' })).rejects.toBe(
      boom,
    )
    expect(dead.sendRequest).toHaveBeenCalledTimes(1)
    expect(ready.sendRequest).not.toHaveBeenCalled()
  })
})

describe('LspClient no-project degrade', () => {
  interface DegradeInternals {
    _ready(): Promise<unknown>
    _open: Map<string, { sentGeneration: number }>
    _generation: number
  }

  interface LogLine {
    level: 'error' | 'info' | 'verbose'
    message: string
  }

  const URI = 'file:///ws/src/a.ts'
  const POS = { line: 0, character: 0 }
  const RANGE = { start: POS, end: POS }

  /** The shape the client actually sees: the server throws inside its handler
   *  and jsonrpc wraps that into -32603 with a per-method prefix. */
  const rpcError = (method: string, detail: string): Error =>
    Object.assign(new Error(`Request ${method} failed with message: ${detail}`), { code: -32603 })

  const tslsNoProject = (method: string): Error =>
    rpcError(
      method,
      `<semantic> TypeScript Server Error (5.9.3)\nNo Project.\nThis is an internal error.`,
    )
  const tsgoNoProject = (method: string): Error =>
    rpcError(method, `no project found for URI ${URI}`)

  function makeDegradeClient(error: Error) {
    const logs: LogLine[] = []
    const sendRequest = vi.fn(async (..._args: unknown[]) => {
      throw error
    })
    const client = new LspClient(
      { kind: 'tsls', cli: 'cli', tsserver: 'tsserver', version: '5.9.3' },
      '/ws',
      () => {},
      {
        logger: {
          error: (message) => {
            logs.push({ level: 'error', message })
          },
          info: (message) => {
            logs.push({ level: 'info', message })
          },
          verbose: (message) => {
            logs.push({ level: 'verbose', message })
          },
        },
      },
    )
    const internals = client as unknown as DegradeInternals
    internals._ready = async () => ({ sendRequest })
    internals._generation = 1
    return { client, internals, sendRequest, logs }
  }

  const degradeLines = (logs: LogLine[]): LogLine[] =>
    logs.filter((line) => line.message.startsWith('no-project degrade'))

  it('degrades a no-project code action to no result and logs the uri', async () => {
    const method = 'textDocument/codeAction'
    const { client, sendRequest, logs } = makeDegradeClient(tslsNoProject(method))

    await expect(client.provideCodeActions(URI, RANGE, {})).resolves.toBeNull()

    expect(sendRequest).toHaveBeenCalledWith(
      method,
      expect.objectContaining({ textDocument: { uri: URI } }),
    )
    const line = degradeLines(logs)[0]
    expect(line?.level).toBe('info')
    expect(line?.message).toContain(method)
    expect(line?.message).toContain(URI)
    expect(line?.message).toContain('didOpen=no, delivered=no')
  })

  const DIALECTS: Array<[string, (method: string) => Error]> = [
    ['tsls', tslsNoProject],
    ['tsgo', tsgoNoProject],
  ]

  it.each(DIALECTS)('treats the %s phrasing as expected, not a failure', async (_name, make) => {
    const { client, logs } = makeDegradeClient(make('textDocument/hover'))

    await expect(client.provideHover(URI, POS)).resolves.toBeNull()
    expect(degradeLines(logs)).toHaveLength(1)
  })

  it('still rejects a genuine LSP error, logging no degrade line', async () => {
    const boom = rpcError('textDocument/hover', 'boom')
    const { client, logs } = makeDegradeClient(boom)

    await expect(client.provideHover(URI, POS)).rejects.toBe(boom)
    expect(degradeLines(logs)).toHaveLength(0)
  })

  it('reports whether the doc was held and delivered, once per state', async () => {
    const { client, internals, logs } = makeDegradeClient(tslsNoProject('textDocument/hover'))
    const hover = () => client.provideHover(URI, POS)

    await hover()
    expect(degradeLines(logs)[0]?.message).toContain('didOpen=no, delivered=no')

    // Held, but this connection never got its didOpen — handshake / replay race.
    internals._open.set(URI, { sentGeneration: 0 })
    await hover()
    expect(degradeLines(logs)[1]?.message).toContain('didOpen=yes, delivered=no')

    // Held and delivered: the server has the doc and still has no project.
    internals._open.set(URI, { sentGeneration: internals._generation })
    await hover()
    expect(degradeLines(logs)[2]?.message).toContain('didOpen=yes, delivered=yes')

    await hover()
    expect(degradeLines(logs)).toHaveLength(3)
  })

  const PROVIDERS: Array<[string, (client: LspClient) => Promise<unknown>]> = [
    ['textDocument/definition', (c) => c.provideDefinition(URI, POS)],
    ['textDocument/references', (c) => c.provideReferences(URI, POS, true)],
    ['textDocument/implementation', (c) => c.provideImplementation(URI, POS)],
    ['textDocument/typeDefinition', (c) => c.provideTypeDefinition(URI, POS)],
    ['textDocument/hover', (c) => c.provideHover(URI, POS)],
    ['textDocument/completion', (c) => c.provideCompletion(URI, POS, { triggerKind: 1 })],
    [
      'textDocument/signatureHelp',
      (c) => c.provideSignatureHelp(URI, POS, { triggerKind: 1, isRetrigger: false }),
    ],
    ['textDocument/documentSymbol', (c) => c.provideDocumentSymbols(URI)],
    ['workspace/symbol', (c) => c.provideWorkspaceSymbols('foo')],
    ['textDocument/rename', (c) => c.provideRenameEdits(URI, POS, 'bar')],
    ['textDocument/semanticTokens/full', (c) => c.provideDocumentSemanticTokens(URI)],
    ['textDocument/codeLens', (c) => c.provideCodeLenses(URI)],
    ['textDocument/codeAction', (c) => c.provideCodeActions(URI, RANGE, {})],
  ]

  it.each(PROVIDERS)('degrades %s to no result', async (method, run) => {
    const { client, sendRequest, logs } = makeDegradeClient(tslsNoProject(method))

    await expect(run(client)).resolves.toBeNull()
    // workspace/symbol also passes a cancellation token, so match the method only.
    expect(sendRequest.mock.calls[0]?.[0]).toBe(method)
    expect(degradeLines(logs)[0]?.message).toContain(method)
  })

  it('keeps the original completion item when resolve degrades', async () => {
    const item = { label: 'foo' }
    const { client, sendRequest } = makeDegradeClient(tslsNoProject('completionItem/resolve'))

    await expect(client.resolveCompletion(item)).resolves.toBe(item)
    expect(sendRequest).toHaveBeenCalledWith('completionItem/resolve', item)
  })

  it('degrades a codeLens resolve to null, so the renderer keeps the original lens', async () => {
    const { client, logs } = makeDegradeClient(tslsNoProject('codeLens/resolve'))

    await expect(client.resolveCodeLens({ range: RANGE, data: { uri: URI } })).resolves.toBeNull()
    expect(degradeLines(logs)[0]?.message).toContain(URI)
  })

  it('does not degrade a connection-lost error — that path retries and cancels', async () => {
    const lost = Object.assign(new Error('Pending response rejected (code -32097)'), {
      code: -32097,
    })
    const { client, logs } = makeDegradeClient(lost)

    await expect(client.provideHover(URI, POS)).rejects.toMatchObject({ name: 'Canceled' })
    expect(degradeLines(logs)).toHaveLength(0)
  })
})

describe('LspClient file references (tsls-only)', () => {
  interface FileReferencesInternals {
    _ready(): Promise<unknown>
    _request<T>(conn: unknown, method: string, params: unknown, token?: unknown): Promise<T>
  }

  const silentLogger = {
    error: () => {},
    info: () => {},
    verbose: () => {},
  }

  function makeFileReferencesClient(kind: 'tsls' | 'native' = 'tsls') {
    const client = new LspClient(
      kind === 'tsls'
        ? { kind: 'tsls', cli: 'cli', tsserver: 'tsserver', version: '5.9.3' }
        : { kind: 'native', binary: 'tsgo', version: '7.0.0' },
      '/ws',
      () => {},
      { logger: silentLogger },
    )
    const internals = client as unknown as FileReferencesInternals
    const ready = vi.fn(async () => ({}))
    internals._ready = ready
    return { client, internals, ready }
  }

  it('sends the tsserver passthrough and converts 1-based spans to LSP locations', async () => {
    const { client, internals } = makeFileReferencesClient()
    const request = vi.fn(async () => ({
      type: 'response',
      body: {
        refs: [
          { file: '/ws/use.ts', start: { line: 3, offset: 10 }, end: { line: 3, offset: 13 } },
        ],
        symbolName: '/ws/lib',
      },
    }))
    internals._request = request as never

    const locations = await client.provideFileReferences('file:///ws/lib.ts')

    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.calls[0]).toEqual([
      {},
      'workspace/executeCommand',
      {
        command: 'typescript.tsserverRequest',
        arguments: ['fileReferences', { file: 'file:///ws/lib.ts' }],
      },
      undefined,
    ])
    expect(locations).toEqual([
      {
        uri: 'file:///ws/use.ts',
        range: { start: { line: 2, character: 9 }, end: { line: 2, character: 12 } },
      },
    ])
  })

  it('returns null without touching the server on the native implementation', async () => {
    const { client, ready } = makeFileReferencesClient('native')

    await expect(client.provideFileReferences('file:///ws/lib.ts')).resolves.toBeNull()
    expect(ready).not.toHaveBeenCalled()
  })

  it('degrades a no-project error to null', async () => {
    const { client, internals } = makeFileReferencesClient()
    internals._request = vi.fn(async () => {
      throw new Error('No Project.')
    }) as never

    await expect(client.provideFileReferences('file:///ws/lib.ts')).resolves.toBeNull()
  })

  it('returns null when the response has no refs array', async () => {
    const { client, internals } = makeFileReferencesClient()
    internals._request = vi.fn(async () => ({ type: 'response', body: {} })) as never

    await expect(client.provideFileReferences('file:///ws/lib.ts')).resolves.toBeNull()
  })
})

describe('LspClient declaration project reuse', () => {
  const root = resolve('workspace')
  const rootConfig = join(root, 'tsconfig.json')
  const subConfig = join(root, 'src/feature/tsconfig.json')
  const declUri = URI.file(join(root, 'typing/shared.d.ts')).toString()
  const srcUri = URI.file(join(root, 'src/feature/use.ts')).toString()
  const POS = { line: 0, character: 0 }
  const silentLogger = { error: () => {}, info: () => {}, verbose: () => {} }
  const tsls = { kind: 'tsls' as const, cli: 'cli', tsserver: 'tsserver', version: '5.9.3' }
  type Mode = 'normal' | 'hold' | 'noProject' | 'defaultOwner' | 'recheckMismatch' | 'failConfirm'
  type DocumentPayload = { uri?: string; universeDeclarationProjectRoot?: boolean }
  type WireMessage = { kind: 'notify' | 'request'; method: string; params: unknown }
  interface ReuseInternals {
    _reuseDeclarationProjects: boolean
    _conn: unknown
    _open: Map<string, unknown>
    _pinnedUris: Set<string>
    _ready(): Promise<unknown>
    _notify(conn: unknown, method: string, params: unknown): void
    _clearConnection(): void
    _sendOpen(conn: unknown, uri: string, doc: unknown): void
    _replayDocuments(conn: unknown): void
  }
  const docOf = (p: unknown) => (p as { textDocument?: DocumentPayload }).textDocument
  const pick = (wire: WireMessage[], kind: WireMessage['kind'], method: string, uri?: string) =>
    wire.filter(
      (e) => e.kind === kind && e.method === method && (!uri || docOf(e.params)?.uri === uri),
    )

  function makeClient(mode: Mode = 'normal') {
    const client = new LspClient(tsls, root, () => {}, { logger: silentLogger })
    client.setProjects([rootConfig, subConfig])
    const internals = client as unknown as ReuseInternals
    const wire: WireMessage[] = []
    const probes: string[] = []
    let release = () => {}
    const gate = new Promise<void>((r) => (release = r))
    let upgraded = false
    const conn = {
      sendRequest: vi.fn(async (method: string, params: unknown) => {
        wire.push({ kind: 'request', method, params })
        if (method !== 'workspace/executeCommand') {
          return method === 'textDocument/hover' ? { contents: 'ok' } : null
        }
        probes.push((params as { arguments: [string, { file: string }] }).arguments[1].file)
        if (mode === 'hold' && probes.length === 1) await gate
        if (mode === 'failConfirm' && upgraded) throw new Error('No Project.')
        if (mode === 'noProject' && !upgraded) throw new Error('No Project.')
        const recheckMismatch = mode === 'recheckMismatch' && probes.length >= 2
        const configFileName =
          mode === 'defaultOwner' || upgraded || recheckMismatch ? rootConfig : subConfig
        return { body: { configFileName, languageServiceDisabled: false } }
      }),
    }
    const notify = (_conn: unknown, method: string, params: unknown) => {
      wire.push({ kind: 'notify', method, params })
      const { uri, universeDeclarationProjectRoot: flag } = docOf(params) ?? {}
      if (method === 'textDocument/didOpen' && uri === declUri && !flag) upgraded = true
    }
    internals._reuseDeclarationProjects = true
    internals._conn = conn
    internals._ready = async () => conn
    internals._notify = notify
    const pinned = (u: string) => internals._pinnedUris.has(u)
    const open = (u: string) => internals._open.has(u)
    return { client, wire, probes, internals, pinned, open, releaseProbe: () => release() }
  }

  it('buffers edits while probing, opens latest once before hover, without blocking other docs', async () => {
    const h = makeClient('hold')
    await h.client.didOpen(srcUri, liveDoc('export const x = 1'))
    const doc = liveDoc('old')
    const openP = h.client.didOpen(declUri, doc)
    await flush()
    const hoverP = h.client.provideHover(declUri, POS)
    doc.setText('latest')
    const changeP = h.client.didChange(declUri, doc, [{ text: 'latest' }])
    const otherP = h.client.provideHover(srcUri, POS)
    await expect(otherP).resolves.toEqual({ contents: 'ok' })
    h.releaseProbe()
    await Promise.all([openP, hoverP, changeP])
    const opens = pick(h.wire, 'notify', 'textDocument/didOpen', declUri)
    const hovers = pick(h.wire, 'request', 'textDocument/hover', declUri)
    expect(opens).toHaveLength(1)
    expect(opens[0]?.params).toMatchObject({
      textDocument: { uri: declUri, text: 'latest', universeDeclarationProjectRoot: true },
    })
    expect(h.wire.indexOf(hovers[0]!)).toBeGreaterThan(h.wire.indexOf(opens[0]!))
    expect(h.wire.find((e) => e.method === 'workspace/executeCommand')?.params).toEqual({
      command: 'typescript.tsserverRequest',
      arguments: ['projectInfo', { file: URI.parse(declUri).fsPath, needFileNameList: false }],
    })
  })

  it('cancels a pending probe on close without a stale open or pin', async () => {
    const h = makeClient('hold')
    const doc = liveDoc('pending')
    const openP = h.client.didOpen(declUri, doc)
    await flush()
    const closeP = h.client.didClose(declUri, doc)
    await flush()
    h.releaseProbe()
    await Promise.all([openP, closeP])
    expect(pick(h.wire, 'notify', 'textDocument/didOpen', declUri)).toHaveLength(0)
    expect([h.pinned(declUri), h.open(declUri)]).toEqual([false, false])
  })

  it('reuses a loaded subproject, then upgrades once for concurrent source references and rename', async () => {
    const h = makeClient()
    await h.client.didOpen(srcUri, liveDoc('export const x = 1'))
    await h.client.didOpen(declUri, liveDoc('declare const shared: number'))
    const first = pick(h.wire, 'notify', 'textDocument/didOpen', declUri)
    expect(first).toHaveLength(1)
    expect(docOf(first[0]?.params)?.universeDeclarationProjectRoot).toBe(true)
    await Promise.all([
      h.client.provideReferences(srcUri, POS, true),
      h.client.provideRenameEdits(srcUri, POS, 'renamed'),
    ])
    const closes = pick(h.wire, 'notify', 'textDocument/didClose', declUri)
    const opens = pick(h.wire, 'notify', 'textDocument/didOpen', declUri)
    expect([closes.length, opens.length]).toEqual([1, 2])
    expect(docOf(opens[1]?.params)?.universeDeclarationProjectRoot).toBeUndefined()
    const upIdx = h.wire.indexOf(opens[1]!)
    expect(upIdx).toBeGreaterThan(h.wire.indexOf(closes[0]!))
    const confirmIdx = h.wire.findIndex(
      (e, i) => i > upIdx && e.method === 'workspace/executeCommand',
    )
    expect(confirmIdx).toBeGreaterThan(upIdx)
    for (const m of ['textDocument/references', 'textDocument/rename']) {
      expect(h.wire.indexOf(pick(h.wire, 'request', m)[0]!)).toBeGreaterThan(confirmIdx)
    }
  })

  const FALLBACKS: Array<[string, Mode]> = [
    ['No Project', 'noProject'],
    ['default attribution', 'defaultOwner'],
  ]
  it.each(FALLBACKS)('falls back to a plain open on %s', async (_label, mode) => {
    const h = makeClient(mode)
    await h.client.didOpen(declUri, liveDoc('declare const x: number'))
    expect(h.probes).toHaveLength(1)
    const opens = pick(h.wire, 'notify', 'textDocument/didOpen', declUri)
    expect(opens).toHaveLength(1)
    expect(docOf(opens[0]?.params)?.universeDeclarationProjectRoot).toBeUndefined()
    expect(pick(h.wire, 'notify', 'textDocument/didClose', declUri)).toHaveLength(0)
  })

  it('leaves non-candidates and prewarm pins on the plain path', async () => {
    const h = makeClient()
    await h.client.didOpen(srcUri, liveDoc('export const x = 1'))
    const seedUri = URI.file(join(root, 'typing/seed.d.ts')).toString()
    await h.client.pinProject(seedUri, 'typescript', 'declare const seed: number')
    const flags = pick(h.wire, 'notify', 'textDocument/didOpen').map(
      (event) => docOf(event.params)?.universeDeclarationProjectRoot,
    )
    expect([flags, h.probes.length, h.pinned(seedUri)]).toEqual([[undefined, undefined], 0, true])
  })

  it('does not let rename succeed when upgrade confirmation fails', async () => {
    const h = makeClient('failConfirm')
    await h.client.didOpen(srcUri, liveDoc('export const x = 1'))
    await h.client.didOpen(declUri, liveDoc('declare const shared: number'))
    await h.client.provideHover(declUri, POS)
    const outcome = await h.client.provideRenameEdits(srcUri, POS, 'renamed').catch((e) => e)
    expect(outcome === null || outcome instanceof Error).toBe(true)
    const opens = pick(h.wire, 'notify', 'textDocument/didOpen', declUri)
    expect(opens).toHaveLength(2)
    expect(docOf(opens[1]?.params)?.universeDeclarationProjectRoot).toBeUndefined()
    expect(pick(h.wire, 'request', 'textDocument/rename')).toHaveLength(0)
    // The wire is already back to default. One failed probe must not poison unrelated queries.
    await h.client.provideReferences(srcUri, POS, true)
    expect(pick(h.wire, 'request', 'textDocument/references')).toHaveLength(1)
    expect(pick(h.wire, 'notify', 'textDocument/didClose')).toHaveLength(1)
  })

  it('does not keep an undelivered declaration when closed before the handshake', async () => {
    const h = makeClient()
    const doc = liveDoc('pending')
    const opening = h.client.didOpen(declUri, doc)
    await h.client.didClose(declUri, doc)
    await opening
    expect(h.open(declUri)).toBe(false)
    expect(h.wire).toHaveLength(0)
  })

  it('does not restore projects for CodeLens while a declaration is deferred', async () => {
    const h = makeClient()
    await h.client.didOpen(srcUri, liveDoc('export const x = 1'))
    await h.client.didOpen(declUri, liveDoc('declare const shared: number'))
    const before = h.wire.length
    const lens = { range: { start: POS, end: POS }, data: { uri: declUri } }
    const results = await Promise.all([
      h.client.provideCodeLenses(declUri),
      h.client.resolveCodeLens(lens),
    ])
    expect(results).toEqual([null, null])
    expect([h.wire.length, h.probes.length]).toEqual([before, 2])
  })

  it('restores a closed deferred target before source references', async () => {
    const h = makeClient()
    const doc = liveDoc('declare const shared: number')
    await h.client.didOpen(srcUri, liveDoc('export const x = 1'))
    await h.client.didOpen(declUri, doc)
    await h.client.didClose(declUri, doc)
    await h.client.provideReferences(srcUri, POS, true)
    const opens = pick(h.wire, 'notify', 'textDocument/didOpen', declUri)
    const closes = pick(h.wire, 'notify', 'textDocument/didClose', declUri)
    const ref = pick(h.wire, 'request', 'textDocument/references', srcUri)[0]!
    expect([opens.length, closes.length, h.pinned(declUri)]).toEqual([2, 1, true])
    expect(docOf(opens[1]?.params)?.universeDeclarationProjectRoot).toBeUndefined()
    const order = [opens[0], closes[0], opens[1], ref].map((e) => h.wire.indexOf(e!))
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('really closes before reopening normally when ownership recheck mismatches', async () => {
    const h = makeClient('recheckMismatch')
    await h.client.didOpen(declUri, liveDoc('declare const x: number'))
    const opens = pick(h.wire, 'notify', 'textDocument/didOpen', declUri)
    const closes = pick(h.wire, 'notify', 'textDocument/didClose', declUri)
    expect([opens.length, closes.length, h.probes.length]).toEqual([2, 1, 2])
    expect(docOf(opens[0]?.params)?.universeDeclarationProjectRoot).toBe(true)
    expect(docOf(opens[1]?.params)?.universeDeclarationProjectRoot).toBeUndefined()
    const order = [opens[0], closes[0], opens[1]].map((e) => h.wire.indexOf(e!))
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('drops a stale probe response after restart replay reopens the document', async () => {
    const h = makeClient('hold')
    const openP = h.client.didOpen(declUri, liveDoc('declare const shared: number'))
    await flush()
    h.internals._clearConnection()
    const freshConn = {}
    h.internals._conn = freshConn
    h.internals._sendOpen(freshConn, declUri, h.internals._open.get(declUri))
    h.releaseProbe()
    await openP
    const opens = pick(h.wire, 'notify', 'textDocument/didOpen', declUri)
    expect([opens.length, h.probes.length]).toEqual([1, 1])
    expect(docOf(opens[0]?.params)?.universeDeclarationProjectRoot).toBeUndefined()
    expect(pick(h.wire, 'notify', 'textDocument/didClose', declUri)).toHaveLength(0)
  })

  it('re-probes a deferred pin after replaying the source on a fresh server', async () => {
    const h = makeClient()
    const doc = liveDoc('declare const shared: number')
    await h.client.didOpen(srcUri, liveDoc('export const x = 1'))
    await h.client.didOpen(declUri, doc)
    await h.client.didClose(declUri, doc)
    h.internals._clearConnection()
    h.internals._reuseDeclarationProjects = true
    h.internals._conn = await h.internals._ready()
    h.wire.length = 0
    h.internals._replayDocuments(h.internals._conn)
    await h.client.provideHover(declUri, POS)
    const opens = pick(h.wire, 'notify', 'textDocument/didOpen')
    expect(opens.map((e) => docOf(e.params)?.uri)).toEqual([srcUri, declUri])
    expect(docOf(opens[1]?.params)?.universeDeclarationProjectRoot).toBe(true)
    expect(h.probes).toHaveLength(4)
  })

  it('does not probe plain .ts, external, dependency, or disabled declarations during a probe', async () => {
    const h = makeClient('hold')
    const heldOpen = h.client.didOpen(declUri, liveDoc('declare const shared: number'))
    await flush()
    const plain = URI.file(join(root, 'src/feature/other.ts')).toString()
    const external = 'file:///elsewhere/outside.d.ts'
    const dep = URI.file(join(root, 'node_modules/pkg/index.d.ts')).toString()
    const disabled = URI.file(join(root, 'typing/disabled.d.ts')).toString()
    for (const uri of [plain, external, dep]) await h.client.didOpen(uri, liveDoc('text'))
    h.internals._reuseDeclarationProjects = false
    await h.client.didOpen(disabled, liveDoc('declare const off: number'))
    const opens = pick(h.wire, 'notify', 'textDocument/didOpen')
    expect(opens.map((e) => docOf(e.params)?.uri)).toEqual([plain, external, dep, disabled])
    const flags = opens.map((e) => docOf(e.params)?.universeDeclarationProjectRoot)
    expect([h.probes.length, flags]).toEqual([1, [undefined, undefined, undefined, undefined]])
    h.releaseProbe()
    await heldOpen
  })
})

/** Electron-as-node exits with code 1 for OOM (not 134), and tsserver's own
 *  stderr only reaches the client as LSP window/logMessage (the TLS wrapper
 *  throws on the child's exit, so its own 10-line stderr tail is just the TLS
 *  stack). These cases pin the evidence path that used to be invisible. */
describe('LspClient crash forensics for Electron-as-node exits', () => {
  const KEY = '__universeReportUnexpectedError__'
  const TLS_STACK = [
    'at file:///x/node_modules/typescript-language-server/lib/cli.mjs:19945:20',
    'at file:///x/node_modules/typescript-language-server/lib/cli.mjs:18643:45',
    'at Set.forEach (<anonymous>)',
    'at file:///x/node_modules/typescript-language-server/lib/cli.mjs:18643:26',
    'at file:///x/node_modules/typescript-language-server/lib/cli.mjs:18350:45',
    'at Set.forEach (<anonymous>)',
    'at ChildProcess.<anonymous> (file:///x/node_modules/typescript-language-server/lib/cli.mjs:18350:26)',
    'at ChildProcess.emit (node:events:509:28)',
    'at ChildProcess._handle.onexit (node:internal/child_process:295:12)',
    'Node.js v24.18.1',
  ]
  const OOM_FATAL =
    'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory'
  /** Real V8 OOM chunk shape: GC preamble lines put the FATAL line past 400
   *  characters, so whole-message truncation would lose the OOM signature. */
  const V8_OOM_CHUNK = [
    '<--- Last few GCs --->',
    '[12345:0x1]    12345 ms: Mark-Compact 4085.2 (4096.0) -> 4012.3 (4096.0) MB, 1234.5 / 0.0 ms  (average mu = 0.123, current mu = 0.123) allocation failure; scavenge might not succeed',
    '[12345:0x1]    13500 ms: Mark-Compact 4090.1 (4096.0) -> 4050.4 (4096.0) MB, 1234.5 / 0.0 ms  (average mu = 0.123, current mu = 0.123) allocation failure; scavenge might not succeed',
    '',
    OOM_FATAL,
  ].join('\n')

  interface CrashInternals {
    _proc: unknown
    _stderrTail: string[]
    _stderrHead: string[]
    _serverLogTail: string[]
    _restartTimestamps: number[]
    _oomRestartCount: number
    _oomPaused: boolean
    _maxTsServerMemoryMb: number
    _starting: Promise<void> | undefined
    _start(): Promise<void>
    _ready(): Promise<unknown>
    _recordStderrLine(line: string): void
    _recordServerLogMessage(type: number | undefined, message: string): void
    _onProcGone(proc: unknown, reason: string): void
  }

  let reported: unknown[]
  let logs: { level: string; message: string }[]

  function makeCrashClient(kind: 'tsls' | 'native' = 'tsls'): {
    client: LspClient
    internals: CrashInternals
    starts: () => number
  } {
    logs = []
    const spec =
      kind === 'native'
        ? ({ kind: 'native', binary: 'tsgo', version: '7.0.0' } as const)
        : ({ kind: 'tsls', cli: 'cli', tsserver: 'tsserver', version: '5.0.0' } as const)
    const client = new LspClient(spec, '/ws', () => {}, {
      logger: {
        error: (m) => logs.push({ level: 'error', message: m }),
        info: (m) => logs.push({ level: 'info', message: m }),
        verbose: (m) => logs.push({ level: 'verbose', message: m }),
      },
    })
    const internals = client as unknown as CrashInternals
    let starts = 0
    // Keep restarts off the real spawn path.
    internals._start = () => {
      starts += 1
      internals._starting = Promise.resolve()
      return internals._starting
    }
    return { client, internals, starts: () => starts }
  }

  function crash(internals: CrashInternals, reason = 'exit code=1 signal=null'): void {
    const proc = {}
    internals._proc = proc
    internals._onProcGone(proc, reason)
  }

  function goneMessage(): string | undefined {
    return logs.find((l) => l.level === 'error' && l.message.includes('server gone'))?.message
  }

  beforeEach(() => {
    reported = []
    ;(globalThis as Record<string, unknown>)[KEY] = (e: unknown) => reported.push(e)
  })

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[KEY]
    vi.useRealTimers()
  })

  it('recognizes Electron-as-node OOM arriving as a multi-line V8 chunk via window/logMessage', () => {
    const { client, internals } = makeCrashClient()
    internals._maxTsServerMemoryMb = 8192
    internals._restartTimestamps.push(...Array(5).fill(Date.now()))
    internals._stderrTail.push(...TLS_STACK)
    internals._recordServerLogMessage(1, V8_OOM_CHUNK)
    const oom: number[] = []
    client.onServerOOM((mb) => oom.push(mb))
    crash(internals)
    expect(oom).toEqual([8192])
    expect(goneMessage()).toContain('serverErrors=')
    expect(goneMessage()).toContain('Reached heap limit')
    const oomErr = reported.find((e) => e instanceof Error && /out of memory/i.test(e.message)) as
      | Error
      | undefined
    expect(oomErr).toBeDefined()
  })

  it('keeps the TLS error headline when the crash stack pushes past the tail window', () => {
    const { internals } = makeCrashClient()
    internals._restartTimestamps.push(...Array(5).fill(Date.now()))
    internals._recordStderrLine(
      'Error: tsserver process has exited (exit code: 1, signal: null). Stopping the server.',
    )
    for (let i = 0; i < 12; i += 1) {
      internals._recordStderrLine(`    at fn${i} (file:///x/cli.mjs:${i}:1)`)
    }
    internals._recordStderrLine('Node.js v24.18.1')
    crash(internals)
    expect(goneMessage()).toContain('tsserver process has exited (exit code: 1')
  })

  it('does not call a plain tsserver exit an OOM but still reports the server error', () => {
    const { client, internals } = makeCrashClient()
    internals._restartTimestamps.push(...Array(5).fill(Date.now()))
    internals._stderrTail.push(...TLS_STACK)
    internals._recordServerLogMessage(
      1,
      'Error: boom-rejection\n    at drop (node:internal/process:1)',
    )
    const oom: number[] = []
    client.onServerOOM((mb) => oom.push(mb))
    crash(internals)
    expect(oom).toEqual([])
    expect(goneMessage()).toContain('serverErrors=')
    expect(goneMessage()).toContain('boom-rejection')
  })

  it('stops auto-restarting after consecutive OOM crashes even when spaced outside the crash window', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'))
    const { client, internals, starts } = makeCrashClient()
    internals._maxTsServerMemoryMb = 4096
    for (let i = 0; i < 4; i += 1) {
      vi.setSystemTime(Date.now() + 33_000)
      internals._recordServerLogMessage(1, OOM_FATAL)
      crash(internals)
    }
    expect(starts()).toBe(3)
    expect(client.state).toBe('error')
  })

  it('forgets the OOM streak after a quiet period and pauses on a fresh streak', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'))
    const { client, internals, starts } = makeCrashClient()
    internals._recordServerLogMessage(1, OOM_FATAL)
    crash(internals)
    crash(internals)
    expect(starts()).toBe(2)
    vi.setSystemTime(Date.now() + 11 * 60_000)
    internals._recordServerLogMessage(1, OOM_FATAL)
    crash(internals)
    crash(internals)
    crash(internals)
    expect(starts()).toBe(5)
    crash(internals)
    expect(starts()).toBe(5)
    expect(internals._oomPaused).toBe(true)
    expect(client.state).toBe('error')
  })

  it('keeps the server paused on request-driven restarts until a manual restart', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'))
    const { client, internals, starts } = makeCrashClient()
    internals._recordServerLogMessage(1, OOM_FATAL)
    for (let i = 0; i < 4; i += 1) crash(internals)
    expect(starts()).toBe(3)
    await expect(internals._ready()).rejects.toThrow(/paused/i)
    expect(starts()).toBe(3)
    await client.restart()
    expect(starts()).toBe(4)
    expect(internals._oomPaused).toBe(false)
  })

  it('reports native (tsgo) OOM without the tsls memory-cap advice', () => {
    const { internals } = makeCrashClient('native')
    internals._restartTimestamps.push(...Array(5).fill(Date.now()))
    internals._recordServerLogMessage(1, 'fatal error: runtime: out of memory')
    crash(internals)
    const oomLine = logs.find((l) => l.level === 'error' && l.message.includes('ran out of memory'))
    expect(oomLine?.message).toContain('tsgo')
    expect(oomLine?.message).not.toContain('js/ts.tsserver.maxMemory')
    expect(oomLine?.message).not.toContain('Electron')
  })

  it('explains the Electron runtime heap cap when maxMemory is at or above it', () => {
    const { internals } = makeCrashClient()
    internals._maxTsServerMemoryMb = 8192
    internals._restartTimestamps.push(...Array(5).fill(Date.now()))
    internals._recordServerLogMessage(1, OOM_FATAL)
    crash(internals)
    const oomLine = logs.find(
      (l) => l.level === 'error' && l.message.includes('tsserver ran out of memory'),
    )
    expect(oomLine?.message).toContain('4096')
  })
})
