/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/services/acp/acpSessionHistory.ts
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  Emitter,
  Event,
  NoopTelemetryService,
  StorageScope,
  URI,
  UriIdentityService,
  type HostPlatform,
  type IStorageService,
  type IWorkspace,
  type IWorkspaceService,
} from '@universe-editor/platform'
import {
  AcpSessionHistoryService,
  FIRST_PROMPT_MAX_LENGTH,
  collectSideTaskDescendants,
  directSideTaskChildren,
  effectiveEntryAuthority,
  isDescendantOrEqual,
  isForeignWorkspaceSession,
  isTranscriptlessEmptyRow,
  sideTaskChildCounts,
  sideTaskParentOf,
  type AcpSessionHistoryEntry,
} from '../acpSessionHistory.js'
import { AcpSideTaskIndexService } from '../acpSideTaskIndex.js'
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'

class FakeStorage implements IStorageService {
  declare readonly _serviceBrand: undefined
  readonly buckets = new Map<StorageScope, Map<string, unknown>>([
    [StorageScope.GLOBAL, new Map()],
    [StorageScope.WORKSPACE, new Map()],
  ])
  readonly setCalls: Array<{ key: string; value: unknown; scope: StorageScope }> = []
  readonly removeCalls: Array<{ key: string; scope: StorageScope }> = []
  private readonly _onDidChangeWorkspaceScope = new Emitter<void>()
  readonly onDidChangeWorkspaceScope = this._onDidChangeWorkspaceScope.event
  async get<T = unknown>(
    key: string,
    scope: StorageScope = StorageScope.GLOBAL,
  ): Promise<T | undefined> {
    return this.buckets.get(scope)?.get(key) as T | undefined
  }
  async set(key: string, value: unknown, scope: StorageScope = StorageScope.GLOBAL): Promise<void> {
    this.buckets.get(scope)!.set(key, value)
    this.setCalls.push({ key, value, scope })
  }
  async remove(key: string, scope: StorageScope = StorageScope.GLOBAL): Promise<void> {
    this.buckets.get(scope)!.delete(key)
    this.removeCalls.push({ key, scope })
  }
  fireWorkspaceScopeChange(): void {
    this._onDidChangeWorkspaceScope.fire()
  }
  /** Convenience for asserting against the legacy "single store" shape. */
  get store(): Map<string, unknown> {
    return this.buckets.get(StorageScope.WORKSPACE)!
  }
}

class FakeWorkspaceService implements IWorkspaceService {
  declare readonly _serviceBrand: undefined
  private _current: IWorkspace | null
  readonly recent = []
  readonly onDidChangeRecent = Event.None
  readonly onDidChangeWorkspace = Event.None
  readonly whenReady: Promise<void> = Promise.resolve()
  constructor(initial: IWorkspace | null = makeFakeWorkspace('/work')) {
    this._current = initial
  }
  get current(): IWorkspace | null {
    return this._current
  }
  setCurrent(w: IWorkspace | null): void {
    this._current = w
  }
  async openFolder(): Promise<void> {}
  async closeFolder(): Promise<void> {}
  async clearRecent(): Promise<void> {}
  async removeRecent(): Promise<void> {}
}

function makeFakeWorkspace(path: string): IWorkspace {
  return { folder: URI.file(path), name: path }
}

interface MakeOptions {
  storage?: FakeStorage
  workspace?: FakeWorkspaceService
  platform?: HostPlatform
}

function makeUriIdentity(platform: HostPlatform): UriIdentityService {
  return new UriIdentityService(platform)
}

function makeService(opts: MakeOptions = {}): {
  svc: AcpSessionHistoryService
  storage: FakeStorage
  workspace: FakeWorkspaceService
} {
  const storage = opts.storage ?? new FakeStorage()
  const workspace = opts.workspace ?? new FakeWorkspaceService()
  const svc = new AcpSessionHistoryService(
    storage,
    workspace,
    new NoopTelemetryService(),
    new StubLoggerService(),
    makeUriIdentity(opts.platform ?? 'linux'),
    new AcpSideTaskIndexService(storage, new NoopTelemetryService(), new StubLoggerService()),
  )
  return { svc, storage, workspace }
}

/** Drain the 100ms debounce + the async set() microtask. */
async function flushWrite(): Promise<void> {
  await new Promise((r) => setTimeout(r, 130))
}

describe('AcpSessionHistoryService — add / list', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage
  beforeEach(() => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
  })
  afterEach(() => {
    svc.dispose()
  })

  it('add prepends a new entry and stamps ids + timestamps', async () => {
    await svc.initialize()
    const before = Date.now()
    const entry = svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 'agent-1',
      title: 'Test',
      cwd: '/work',
    })
    const after = Date.now()
    expect(entry.id).toBe('agent-1')
    expect(entry.createdAt).toBeGreaterThanOrEqual(before)
    expect(entry.createdAt).toBeLessThanOrEqual(after)
    expect(entry.lastUsedAt).toBe(entry.createdAt)
    expect(svc.list()).toHaveLength(1)
    expect(svc.list()[0]).toBe(entry)
  })

  it('add replaces the prior row when (agentId, sessionIdOnAgent) collides — keeps createdAt', async () => {
    await svc.initialize()
    const first = svc.add({ agentId: 'fake', sessionIdOnAgent: 'a', title: 'v1' })
    // Force timestamp drift so the assertion on lastUsedAt is meaningful.
    await new Promise((r) => setTimeout(r, 5))
    const second = svc.add({ agentId: 'fake', sessionIdOnAgent: 'a', title: 'v2' })
    expect(svc.list()).toHaveLength(1)
    expect(second.id).toBe(first.id)
    expect(second.createdAt).toBe(first.createdAt)
    expect(second.lastUsedAt).toBeGreaterThan(first.lastUsedAt)
    expect(svc.list()[0]?.title).toBe('v2')
  })

  it('list orders most-recently-added first', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'one' })
    svc.add({ agentId: 'a', sessionIdOnAgent: '2', title: 'two' })
    svc.add({ agentId: 'a', sessionIdOnAgent: '3', title: 'three' })
    expect(svc.list().map((e) => e.title)).toEqual(['three', 'two', 'one'])
  })

  it('add omits cwd field when not provided (exactOptionalPropertyTypes)', async () => {
    await svc.initialize()
    const entry = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    expect('cwd' in entry).toBe(false)
  })

  it('add stores a caller-supplied collapseMode (fork children seed the source value)', async () => {
    await svc.initialize()
    const entry = svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'child-1',
      title: 't',
      collapseMode: 'onlyMessage',
    })
    expect(entry.collapseMode).toBe('onlyMessage')
    expect(svc.get('child-1')?.collapseMode).toBe('onlyMessage')
  })

  it('add omits collapseMode when neither the input nor the prior row supplies one', async () => {
    await svc.initialize()
    const entry = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    expect('collapseMode' in entry).toBe(false)
  })

  it('re-adding the same key without a mode carries over the persisted collapseMode', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't', collapseMode: 'expanded' })
    const readded = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't2' })
    expect(readded.collapseMode).toBe('expanded')
  })

  it('an explicit collapseMode on re-add overrides the carried-over value', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't', collapseMode: 'collapsed' })
    const readded = svc.add({
      agentId: 'a',
      sessionIdOnAgent: '1',
      title: 't2',
      collapseMode: 'onlyMessage',
    })
    expect(readded.collapseMode).toBe('onlyMessage')
  })

  it('truncates to the 100-entry LRU ceiling', async () => {
    await svc.initialize()
    for (let i = 0; i < 105; i++) {
      svc.add({ agentId: 'a', sessionIdOnAgent: `s${i}`, title: `t${i}` })
    }
    expect(svc.list()).toHaveLength(100)
    // The most-recently-added (s104) must be first; the oldest five must be dropped.
    expect(svc.list()[0]?.sessionIdOnAgent).toBe('s104')
    expect(svc.list().some((e) => e.sessionIdOnAgent === 's0')).toBe(false)
  })

  it('publishes to the entries observable', async () => {
    await svc.initialize()
    expect(svc.entries.get()).toEqual([])
    svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    expect(svc.entries.get()).toHaveLength(1)
  })

  it('stores an automation stamp and carries it across re-adds', async () => {
    await svc.initialize()
    const automation = {
      triggerId: 'swarm-triage',
      triggerName: 'Swarm 分诊',
      eventKey: 'swarm:42',
      runId: 'run-1',
    }
    svc.add({ agentId: 'a', sessionIdOnAgent: 'auto-1', title: 't', automation })
    const readded = svc.add({ agentId: 'a', sessionIdOnAgent: 'auto-1', title: 't2' })
    expect(readded.automation).toEqual(automation)
  })

  it('setAutomationResult records verdict / summary / outcome and keeps the origin', async () => {
    await svc.initialize()
    const automation = {
      triggerId: 'swarm-triage',
      triggerName: 'Swarm 分诊',
      eventKey: 'swarm:42',
      runId: 'run-1',
      runDir: '/userData/triggers/runs/run-1',
    }
    svc.add({ agentId: 'a', sessionIdOnAgent: 'auto-1', title: 't', automation })
    svc.setAutomationResult('auto-1', {
      verdict: 'escalate',
      summary: 'needs a human',
      outcome: 'completed',
    })
    expect(svc.get('auto-1')?.automation).toEqual({
      ...automation,
      verdict: 'escalate',
      summary: 'needs a human',
      outcome: 'completed',
    })
  })

  it('setAutomationResult is a no-op for manual rows and unknown ids', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: 'manual-1', title: 't' })
    svc.setAutomationResult('manual-1', { outcome: 'completed' })
    svc.setAutomationResult('missing', { outcome: 'completed' })
    expect(svc.get('manual-1')?.automation).toBeUndefined()
  })

  it('persists automation and restores it after a restart', async () => {
    await svc.initialize()
    const automation = {
      triggerId: 'swarm-triage',
      triggerName: 'Swarm 分诊',
      eventKey: 'swarm:42',
      runId: 'run-1',
      runDir: '/userData/triggers/runs/run-1',
    }
    svc.add({ agentId: 'a', sessionIdOnAgent: 'auto-1', title: 't', automation })
    svc.setAutomationResult('auto-1', { verdict: 'info', summary: 'done', outcome: 'completed' })
    await flushWrite()

    const restarted = makeService({ storage }).svc
    try {
      await restarted.initialize()
      expect(restarted.get('auto-1')?.automation).toEqual({
        ...automation,
        verdict: 'info',
        summary: 'done',
        outcome: 'completed',
      })
    } finally {
      restarted.dispose()
    }
  })

  it('keeps an automation row without runDir (older v8 payloads)', async () => {
    await svc.initialize()
    svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'auto-legacy',
      title: 't',
      automation: {
        triggerId: 'trig',
        triggerName: 'Trigger',
        eventKey: 'event:1',
        runId: 'run-1',
      },
    })
    await flushWrite()
    const restarted = makeService({ storage }).svc
    try {
      await restarted.initialize()
      expect(restarted.get('auto-legacy')?.automation?.runDir).toBeUndefined()
    } finally {
      restarted.dispose()
    }
  })

  it('keeps recorded provider bindings when the same session is re-added', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: 's-provider', title: 't' })
    const binding = {
      kind: 'provider' as const,
      providerId: 'acme',
      protocol: 'anthropic-messages' as const,
      endpointHost: 'gateway.example.com',
      source: { kind: 'layer' as const, layer: 'local' as const },
    }
    svc.setHistoryProviderBindings('s-provider', [binding])
    svc.add({ agentId: 'a', sessionIdOnAgent: 's-provider', title: 't2' })
    expect(svc.get('s-provider')?.providerBindings).toEqual([binding])
  })

  it('strips malformed provider bindings during hydration without dropping the row', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 9,
      entries: [
        {
          id: 's-bad',
          agentId: 'a',
          sessionIdOnAgent: 's-bad',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          providerBindings: [{ kind: 'mystery' }],
        },
      ],
    })
    await svc.initialize()
    expect(svc.get('s-bad')?.title).toBe('t')
    expect(svc.get('s-bad')?.providerBindings).toBeUndefined()
  })

  it('drops a malformed automation field during hydration', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 8,
      entries: [
        {
          id: 'auto-1',
          agentId: 'a',
          sessionIdOnAgent: 'auto-1',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          automation: { triggerId: 'x' },
        },
      ],
    })
    await svc.initialize()
    expect(svc.list()).toEqual([])
  })

  it('drops an automation row whose runDir is not a string during hydration', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 8,
      entries: [
        {
          id: 'auto-1',
          agentId: 'a',
          sessionIdOnAgent: 'auto-1',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          automation: {
            triggerId: 'trig',
            triggerName: 'Trigger',
            eventKey: 'event:1',
            runId: 'run-1',
            runDir: 42,
          },
        },
      ],
    })
    await svc.initialize()
    expect(svc.list()).toEqual([])
  })

  it('caps non-pinned automation rows at 30 without evicting manual rows', async () => {
    await svc.initialize()
    for (let i = 0; i < 60; i++) {
      svc.add({
        agentId: 'a',
        sessionIdOnAgent: `auto-${i}`,
        title: `a${i}`,
        automation: {
          triggerId: 'trig',
          triggerName: 'Trigger',
          eventKey: `event:${i}`,
          runId: `run-${i}`,
        },
      })
    }
    for (let i = 0; i < 60; i++) {
      svc.add({ agentId: 'a', sessionIdOnAgent: `manual-${i}`, title: `m${i}` })
    }
    const list = svc.list()
    expect(list.filter((e) => e.automation !== undefined)).toHaveLength(30)
    expect(list.filter((e) => e.automation === undefined)).toHaveLength(60)
    // The newest 30 automated rows survive; the oldest are evicted first.
    const automationIds = list
      .filter((e) => e.automation !== undefined)
      .map((e) => e.sessionIdOnAgent)
    expect(automationIds).toContain('auto-59')
    expect(automationIds).not.toContain('auto-29')
  })

  it('pinned automation rows are exempt from the 30-row cap', async () => {
    await svc.initialize()
    svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'auto-pinned',
      title: 'pinned',
      automation: {
        triggerId: 'trig',
        triggerName: 'Trigger',
        eventKey: 'event:pinned',
        runId: 'run-pinned',
      },
    })
    svc.setHistoryPinned('auto-pinned', true)
    for (let i = 0; i < 110; i++) {
      svc.add({
        agentId: 'a',
        sessionIdOnAgent: `auto-${i}`,
        title: `a${i}`,
        automation: {
          triggerId: 'trig',
          triggerName: 'Trigger',
          eventKey: `event:${i}`,
          runId: `run-${i}`,
        },
      })
    }
    const list = svc.list()
    expect(list.find((e) => e.sessionIdOnAgent === 'auto-pinned')).toBeDefined()
    expect(list.filter((e) => e.automation !== undefined)).toHaveLength(31)
  })

  it('add stores sideTaskOf / sideTaskQuote verbatim', async () => {
    await svc.initialize()
    const entry = svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'child-1',
      title: 'quote summary',
      sideTaskOf: 'parent-1',
      sideTaskQuote: 'some selected text',
    })
    expect(entry.sideTaskOf).toBe('parent-1')
    expect(entry.sideTaskQuote).toBe('some selected text')
    expect(svc.get('child-1')?.sideTaskOf).toBe('parent-1')
  })

  it('re-adding the same key carries over sideTaskOf / sideTaskQuote', async () => {
    await svc.initialize()
    svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'child-1',
      title: 'quote summary',
      sideTaskOf: 'parent-1',
      sideTaskQuote: 'some selected text',
    })
    const readded = svc.add({ agentId: 'a', sessionIdOnAgent: 'child-1', title: 'new title' })
    expect(readded.title).toBe('new title')
    expect(readded.sideTaskOf).toBe('parent-1')
    expect(readded.sideTaskQuote).toBe('some selected text')
  })

  it('setSideTaskAnchorMessageId is write-once and survives re-add', async () => {
    await svc.initialize()
    svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'child-1',
      title: 'quote summary',
      sideTaskOf: 'parent-1',
    })
    svc.setSideTaskAnchorMessageId('child-1', 'anchor-1')
    expect(svc.get('child-1')?.sideTaskAnchorMessageId).toBe('anchor-1')

    // Write-once: a later id is ignored.
    svc.setSideTaskAnchorMessageId('child-1', 'anchor-2')
    expect(svc.get('child-1')?.sideTaskAnchorMessageId).toBe('anchor-1')

    // Unknown id is a no-op.
    svc.setSideTaskAnchorMessageId('nope', 'anchor-3')
    expect(svc.get('nope')).toBeUndefined()

    // Carried across re-add.
    const readded = svc.add({ agentId: 'a', sessionIdOnAgent: 'child-1', title: 'new title' })
    expect(readded.sideTaskAnchorMessageId).toBe('anchor-1')
  })

  it('clearSideTaskAnchorMessageId un-pins the anchor so the next prompt can re-pin it', async () => {
    await svc.initialize()
    svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'child-1',
      title: 'quote summary',
      sideTaskOf: 'parent-1',
    })
    svc.setSideTaskAnchorMessageId('child-1', 'anchor-1')

    svc.clearSideTaskAnchorMessageId('child-1')
    expect(svc.get('child-1')?.sideTaskAnchorMessageId).toBeUndefined()
    // The row itself (and its side-task link) survives the clear.
    expect(svc.get('child-1')?.sideTaskOf).toBe('parent-1')

    // No longer write-once: the next own prompt pins the new boundary.
    svc.setSideTaskAnchorMessageId('child-1', 'anchor-2')
    expect(svc.get('child-1')?.sideTaskAnchorMessageId).toBe('anchor-2')

    // Unknown id is a no-op; clearing again is idempotent.
    svc.clearSideTaskAnchorMessageId('nope')
    expect(svc.get('nope')).toBeUndefined()
    svc.clearSideTaskAnchorMessageId('child-1')
    svc.clearSideTaskAnchorMessageId('child-1')
    expect(svc.get('child-1')?.sideTaskAnchorMessageId).toBeUndefined()
  })

  it('replaceSideTaskAnchorMessageId migrates only the matching pinned id', async () => {
    await svc.initialize()
    svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'child-1',
      title: 'quote summary',
      sideTaskOf: 'parent-1',
    })
    svc.setSideTaskAnchorMessageId('child-1', 'anchor-1')

    // A non-matching old id must not overwrite the pin.
    svc.replaceSideTaskAnchorMessageId('child-1', 'other', 'anchor-x')
    expect(svc.get('child-1')?.sideTaskAnchorMessageId).toBe('anchor-1')

    // Compare-and-replace follows a retry's fresh wire uuid.
    svc.replaceSideTaskAnchorMessageId('child-1', 'anchor-1', 'anchor-2')
    expect(svc.get('child-1')?.sideTaskAnchorMessageId).toBe('anchor-2')

    // Unknown session is a no-op.
    svc.replaceSideTaskAnchorMessageId('nope', 'anchor-2', 'anchor-3')
    expect(svc.get('nope')).toBeUndefined()

    // The migrated anchor survives re-add like the original pin.
    const readded = svc.add({ agentId: 'a', sessionIdOnAgent: 'child-1', title: 'new title' })
    expect(readded.sideTaskAnchorMessageId).toBe('anchor-2')
  })

  it('addRetractedMessageId appends, dedupes, and survives re-add', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })

    svc.addRetractedMessageId('s1', 'mid-1')
    svc.addRetractedMessageId('s1', 'mid-2')
    expect(svc.get('s1')?.retractedMessageIds).toEqual(['mid-1', 'mid-2'])

    // Deduped: a repeat id is ignored.
    svc.addRetractedMessageId('s1', 'mid-1')
    expect(svc.get('s1')?.retractedMessageIds).toEqual(['mid-1', 'mid-2'])

    // Unknown id is a no-op.
    svc.addRetractedMessageId('nope', 'mid-3')
    expect(svc.get('nope')).toBeUndefined()

    // Carried across re-add (the upsert incoming row never carries the field).
    const readded = svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 'new title' })
    expect(readded.retractedMessageIds).toEqual(['mid-1', 'mid-2'])
  })
})

describe('AcpSessionHistoryService — touch / remove / clear', () => {
  let svc: AcpSessionHistoryService
  beforeEach(() => {
    svc = makeService().svc
  })
  afterEach(() => {
    svc.dispose()
  })

  it('touch bumps lastUsedAt and moves the entry to the head', async () => {
    await svc.initialize()
    const a = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'a' })
    svc.add({ agentId: 'a', sessionIdOnAgent: '2', title: 'b' })
    await new Promise((r) => setTimeout(r, 5))
    svc.touch(a.id)
    expect(svc.list()[0]?.id).toBe(a.id)
    expect(svc.list()[0]?.lastUsedAt).toBeGreaterThan(a.lastUsedAt)
  })

  it('touch is a silent no-op for unknown ids', async () => {
    await svc.initialize()
    svc.touch('nope')
    expect(svc.list()).toEqual([])
  })

  it('rekey moves a row onto a new durable id, keeping every other field', async () => {
    await svc.initialize()
    const a = svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'old',
      title: 'kept title',
      cwd: '/w',
      hasMessages: false,
      configOptions: { model: 'sonnet' },
      mcpServerNames: ['fs'],
    })
    svc.setHistoryManualTitle('old')

    svc.rekey('old', 'new')

    expect(svc.get('old')).toBeUndefined()
    const moved = svc.get('new')
    expect(moved?.sessionIdOnAgent).toBe('new')
    expect(moved?.title).toBe('kept title')
    expect(moved?.cwd).toBe('/w')
    expect(moved?.hasMessages).toBe(false)
    expect(moved?.configOptions).toEqual({ model: 'sonnet' })
    expect(moved?.mcpServerNames).toEqual(['fs'])
    expect(moved?.manualTitle).toBe(true)
    expect(moved?.createdAt).toBe(a.createdAt)
    expect(svc.list()).toHaveLength(1)
  })

  it('rekey collapses a row already sitting on the target id', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: 'old', title: 'source' })
    svc.add({ agentId: 'a', sessionIdOnAgent: 'new', title: 'squatter' })

    svc.rekey('old', 'new')

    expect(svc.list()).toHaveLength(1)
    expect(svc.get('new')?.title).toBe('source')
  })

  it('rekey is a no-op for unknown ids, equal ids and an empty target', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'a' })
    svc.rekey('nope', 'x')
    svc.rekey('1', '1')
    svc.rekey('1', '')
    expect(svc.list().map((e) => e.id)).toEqual(['1'])
  })

  it('remove deletes a single entry', async () => {
    await svc.initialize()
    const a = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'a' })
    svc.add({ agentId: 'a', sessionIdOnAgent: '2', title: 'b' })
    svc.remove(a.id)
    expect(svc.list().map((e) => e.sessionIdOnAgent)).toEqual(['2'])
  })

  it('remove is a no-op for unknown ids', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'a' })
    svc.remove('nope')
    expect(svc.list()).toHaveLength(1)
  })

  it('clear wipes everything', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'a' })
    svc.add({ agentId: 'a', sessionIdOnAgent: '2', title: 'b' })
    svc.clear()
    expect(svc.list()).toEqual([])
  })
})

describe('AcpSessionHistoryService — persistence', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage
  beforeEach(() => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
  })
  afterEach(() => {
    svc.dispose()
  })

  it('writes to storage WORKSPACE scope when a folder is open', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    expect(storage.setCalls.length).toBe(0) // debounced
    await flushWrite()
    expect(storage.setCalls.length).toBe(1)
    const call = storage.setCalls[0]!
    expect(call.key).toBe('acp.sessionHistory')
    expect(call.scope).toBe(StorageScope.WORKSPACE)
    const persisted = call.value as { schemaVersion: number; entries: unknown[] }
    expect(persisted.schemaVersion).toBe(9)
    expect(persisted.entries).toHaveLength(1)
  })

  it('persists a caller-supplied collapseMode and restores it after a restart', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't', collapseMode: 'hideThinking' })
    await flushWrite()

    const restarted = makeService({ storage }).svc
    try {
      await restarted.initialize()
      expect(restarted.get('s1')?.collapseMode).toBe('hideThinking')
    } finally {
      restarted.dispose()
    }
  })

  it('persists deletion tombstones and keeps them across a restart', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: 'gone', title: 't', cwd: '/work' })
    svc.removeDeleted('gone')
    await flushWrite()
    const persisted = storage.setCalls.at(-1)!.value as { deleted?: readonly string[] }
    expect(persisted.deleted).toEqual(['gone'])

    const restarted = makeService({ storage }).svc
    try {
      await restarted.initialize()
      restarted.bulkMergeFromAgent(
        'fake',
        [{ sessionId: 'gone', cwd: '/work', title: 't', updatedAt: null }],
        '/work',
        undefined,
        'worktree',
      )
      expect(restarted.get('gone')).toBeUndefined()
    } finally {
      restarted.dispose()
    }
  })

  it('drops a persisted row covered by a tombstone (crash between delete and sweep)', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 7,
      entries: [
        {
          id: 'gone',
          agentId: 'a',
          sessionIdOnAgent: 'gone',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
        },
        {
          id: 'kept',
          agentId: 'a',
          sessionIdOnAgent: 'kept',
          title: 'k',
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
      deleted: ['gone'],
    })
    await svc.initialize()
    expect(svc.get('gone')).toBeUndefined()
    expect(svc.get('kept')).toBeDefined()
  })

  it('prunes persisted transcriptless empty rows on load, keeping messaged and side-task rows', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 8,
      entries: [
        {
          id: 'empty',
          agentId: 'a',
          sessionIdOnAgent: 'empty',
          title: 'e',
          createdAt: 1,
          lastUsedAt: 4,
          hasMessages: false,
        },
        {
          id: 'messaged',
          agentId: 'a',
          sessionIdOnAgent: 'messaged',
          title: 'm',
          createdAt: 1,
          lastUsedAt: 3,
          hasMessages: true,
        },
        {
          id: 'side',
          agentId: 'a',
          sessionIdOnAgent: 'side',
          title: 's',
          createdAt: 1,
          lastUsedAt: 2,
          hasMessages: false,
          sideTaskOf: 'messaged',
        },
        {
          id: 'legacy',
          agentId: 'a',
          sessionIdOnAgent: 'legacy',
          title: 'l',
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
      deleted: [],
    })
    await svc.initialize()
    expect(svc.get('empty')).toBeUndefined()
    expect(svc.get('messaged')).toBeDefined()
    expect(svc.get('side')?.sideTaskOf).toBe('messaged')
    expect(svc.get('legacy')).toBeDefined()
  })

  it('keeps an empty row added in memory before the persisted load completes', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 8,
      entries: [
        {
          id: 'stale-empty',
          agentId: 'a',
          sessionIdOnAgent: 'stale-empty',
          title: 'stale',
          createdAt: 1,
          lastUsedAt: 2,
          hasMessages: false,
        },
      ],
      deleted: [],
    })
    svc.add({
      agentId: 'a',
      sessionIdOnAgent: 'live-empty',
      title: 'live',
      hasMessages: false,
    })
    await svc.initialize()
    expect(svc.get('stale-empty')).toBeUndefined()
    expect(svc.get('live-empty')).toBeDefined()
  })

  it('clear() forgets tombstones so a later sweep can re-import', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: 'gone', title: 't', cwd: '/work' })
    svc.removeDeleted('gone')
    svc.clear()

    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 'gone', cwd: '/work', title: 't', updatedAt: null }],
      '/work',
      undefined,
      'worktree',
    )
    expect(svc.get('gone')).toBeDefined()
  })

  it('coalesces a burst of writes into a single set() call', async () => {
    await svc.initialize()
    for (let i = 0; i < 5; i++) {
      svc.add({ agentId: 'a', sessionIdOnAgent: `s${i}`, title: `t${i}` })
    }
    await flushWrite()
    expect(storage.setCalls.length).toBe(1)
  })

  it('hydrates from storage on initialize() — sorted by lastUsedAt desc', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'h1-x',
          agentId: 'a',
          sessionIdOnAgent: '1',
          title: 'old',
          createdAt: 1,
          lastUsedAt: 1,
        },
        {
          id: 'h2-x',
          agentId: 'a',
          sessionIdOnAgent: '2',
          title: 'new',
          createdAt: 2,
          lastUsedAt: 10,
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.title)).toEqual(['new', 'old'])
  })

  it('ignores entries with an unknown schemaVersion (fails closed, empty list)', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 999,
      entries: [
        { id: 'x', agentId: 'a', sessionIdOnAgent: 's', title: 't', createdAt: 1, lastUsedAt: 1 },
      ],
    })
    await svc.initialize()
    expect(svc.list()).toEqual([])
  })

  it('drops malformed entries during hydration but keeps the rest', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        { id: 'ok', agentId: 'a', sessionIdOnAgent: 'ok', title: 't', createdAt: 1, lastUsedAt: 2 },
        { id: 1 }, // garbage
        null,
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.id)).toEqual(['ok'])
  })

  it('hydrates entries that lack side-task fields (no migration needed)', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'plain',
          agentId: 'a',
          sessionIdOnAgent: 'plain',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
        },
        {
          id: 'child',
          agentId: 'a',
          sessionIdOnAgent: 'child',
          title: 'q',
          createdAt: 1,
          lastUsedAt: 2,
          sideTaskOf: 'plain',
          sideTaskQuote: 'quoted',
        },
      ],
    })
    await svc.initialize()
    const plain = svc.get('plain')
    expect(plain?.sideTaskOf).toBeUndefined()
    expect(plain?.sideTaskQuote).toBeUndefined()
    expect(svc.get('child')?.sideTaskOf).toBe('plain')
  })

  it('drops entries whose side-task fields have non-string values', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        { id: 'ok', agentId: 'a', sessionIdOnAgent: 'ok', title: 't', createdAt: 1, lastUsedAt: 2 },
        {
          id: 'bad',
          agentId: 'a',
          sessionIdOnAgent: 'bad',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          sideTaskOf: 42,
        },
        {
          id: 'bad-anchor',
          agentId: 'a',
          sessionIdOnAgent: 'bad-anchor',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          sideTaskAnchorMessageId: 42,
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.id)).toEqual(['ok'])
  })

  it('persists retractedMessageIds and hydrates them back verbatim', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.addRetractedMessageId('s1', 'mid-1')
    svc.addRetractedMessageId('s1', 'mid-2')
    await flushWrite()
    const call = storage.setCalls.at(-1)!
    const persisted = call.value as { entries: Array<{ retractedMessageIds?: string[] }> }
    expect(persisted.entries[0]?.retractedMessageIds).toEqual(['mid-1', 'mid-2'])
  })

  it('hydrates retractedMessageIds and drops rows whose value is not a string array', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 2,
      entries: [
        {
          id: 'ok',
          agentId: 'a',
          sessionIdOnAgent: 'ok',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          retractedMessageIds: ['mid-1'],
        },
        {
          id: 'bad',
          agentId: 'a',
          sessionIdOnAgent: 'bad',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          retractedMessageIds: 'mid-1',
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.id)).toEqual(['ok'])
    expect(svc.get('ok')?.retractedMessageIds).toEqual(['mid-1'])
  })

  it('normalizes legacy entries whose id !== sessionIdOnAgent so get(sessionIdOnAgent) hits', async () => {
    // Regression: legacy persisted shape used auto-increment ids like 'h5-mpl5owcr'
    // while the agent's sessionId lives in `sessionIdOnAgent`. The current schema
    // requires `id === sessionIdOnAgent`; without normalization, restoring a session
    // via history.get(sessionIdOnAgent) misses and the editor sits on a permanent spinner.
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'h5-mpl5owcr',
          agentId: 'claude-code',
          sessionIdOnAgent: '04470b5c-fcf7-473e-814d-cb9f2ac997f3',
          title: '你的工作目录是？',
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
    })
    await svc.initialize()
    const got = svc.get('04470b5c-fcf7-473e-814d-cb9f2ac997f3')
    expect(got).toBeDefined()
    expect(got?.id).toBe('04470b5c-fcf7-473e-814d-cb9f2ac997f3')
    expect(got?.title).toBe('你的工作目录是？')
  })

  it('persists the aiFix flag and hydrates it back', async () => {
    await svc.initialize()
    svc.add({ agentId: 'codex', sessionIdOnAgent: 'fix-1', title: 'AI Fix: a.ts', aiFix: true })
    svc.add({ agentId: 'a', sessionIdOnAgent: 'plain-1', title: 't' })
    await flushWrite()
    const call = storage.setCalls.at(-1)!
    const persisted = call.value as {
      entries: Array<{ sessionIdOnAgent: string; aiFix?: boolean }>
    }
    expect(persisted.entries.find((e) => e.sessionIdOnAgent === 'fix-1')?.aiFix).toBe(true)
    // Plain sessions stay absent (not `false`) so the payload doesn't grow.
    expect(persisted.entries.find((e) => e.sessionIdOnAgent === 'plain-1')).not.toHaveProperty(
      'aiFix',
    )

    // Round-trip through hydration.
    const made2 = makeService({ storage })
    const svc2 = made2.svc
    try {
      await svc2.initialize()
      expect(svc2.get('fix-1')?.aiFix).toBe(true)
      expect(svc2.get('plain-1')?.aiFix).toBeUndefined()
    } finally {
      svc2.dispose()
    }
  })

  it('hydrates v3 rows that predate the aiFix field', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 3,
      entries: [
        {
          id: 'old',
          agentId: 'a',
          sessionIdOnAgent: 'old',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
        },
      ],
    })
    await svc.initialize()
    expect(svc.get('old')?.aiFix).toBeUndefined()
  })

  it('drops rows whose aiFix field is not a boolean', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 3,
      entries: [
        { id: 'ok', agentId: 'a', sessionIdOnAgent: 'ok', title: 't', createdAt: 1, lastUsedAt: 2 },
        {
          id: 'bad',
          agentId: 'a',
          sessionIdOnAgent: 'bad',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          aiFix: 'yes',
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.id)).toEqual(['ok'])
  })

  it('re-adding the same key carries over aiFix', async () => {
    await svc.initialize()
    svc.add({ agentId: 'codex', sessionIdOnAgent: 'fix-1', title: 'AI Fix: a.ts', aiFix: true })
    // A later upsert (e.g. title refresh) that doesn't mention aiFix must not
    // strip the flag — resumeSession relies on it to rebuild suppressDefaults.
    const readded = svc.add({ agentId: 'codex', sessionIdOnAgent: 'fix-1', title: 'AI Fix: a.ts' })
    expect(readded.aiFix).toBe(true)
  })

  it('persists the derivedTitle flag and hydrates it back', async () => {
    await svc.initialize()
    svc.add({ agentId: 'a', sessionIdOnAgent: 'derived-1', title: 'line one' })
    svc.setHistoryDerivedTitle('derived-1')
    svc.add({ agentId: 'a', sessionIdOnAgent: 'plain-1', title: 't' })
    await flushWrite()
    const call = storage.setCalls.at(-1)!
    const persisted = call.value as {
      entries: Array<{ sessionIdOnAgent: string; derivedTitle?: boolean }>
    }
    expect(persisted.entries.find((e) => e.sessionIdOnAgent === 'derived-1')?.derivedTitle).toBe(
      true,
    )
    // Plain sessions stay absent (not `false`) so the payload doesn't grow.
    expect(persisted.entries.find((e) => e.sessionIdOnAgent === 'plain-1')).not.toHaveProperty(
      'derivedTitle',
    )

    // Round-trip through hydration.
    const made2 = makeService({ storage })
    const svc2 = made2.svc
    try {
      await svc2.initialize()
      expect(svc2.get('derived-1')?.derivedTitle).toBe(true)
      expect(svc2.get('plain-1')?.derivedTitle).toBeUndefined()
    } finally {
      svc2.dispose()
    }
  })

  it('hydrates v4 rows that predate the derivedTitle field', async () => {
    // Regression guard: v4 buckets (pre-derivedTitle) must still be accepted —
    // silently dropping them would wipe the user's whole session list.
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 4,
      entries: [
        {
          id: 'old',
          agentId: 'a',
          sessionIdOnAgent: 'old',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
        },
      ],
    })
    await svc.initialize()
    expect(svc.get('old')).toBeDefined()
    expect(svc.get('old')?.derivedTitle).toBeUndefined()
  })

  it('drops rows whose derivedTitle field is not a boolean', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 4,
      entries: [
        { id: 'ok', agentId: 'a', sessionIdOnAgent: 'ok', title: 't', createdAt: 1, lastUsedAt: 2 },
        {
          id: 'bad',
          agentId: 'a',
          sessionIdOnAgent: 'bad',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          derivedTitle: 'x',
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.id)).toEqual(['ok'])
  })

  it('initialize() is idempotent — second call resolves without re-reading', async () => {
    await svc.initialize()
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'late',
          agentId: 'a',
          sessionIdOnAgent: 's',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().some((e) => e.id === 'late')).toBe(false)
  })

  it('merges entries added before initialize() finishes with the persisted set', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'persisted',
          agentId: 'a',
          sessionIdOnAgent: 'persisted-s',
          title: 'persisted',
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
    })
    // Add BEFORE initialize() completes — the early add wins on its own row.
    svc.add({ agentId: 'a', sessionIdOnAgent: 'early-s', title: 'early' })
    await svc.initialize()
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toContain('early-s')
    expect(ids).toContain('persisted-s')
  })

  it('loads entries that carry configOptions verbatim', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'h1-v2',
          agentId: 'a',
          sessionIdOnAgent: 'with-opts',
          title: 'has opts',
          createdAt: 1,
          lastUsedAt: 1,
          configOptions: { model: 'claude-sonnet-4-6', thought_level: 'high' },
        },
      ],
    })
    await svc.initialize()
    const entry = svc.list()[0]
    expect(entry?.configOptions).toEqual({
      model: 'claude-sonnet-4-6',
      thought_level: 'high',
    })
  })

  it('rejects entries whose configOptions has non-string values', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'bad',
          agentId: 'a',
          sessionIdOnAgent: 'bad',
          title: 't',
          createdAt: 1,
          lastUsedAt: 1,
          configOptions: { model: 123 },
        },
        {
          id: 'good',
          agentId: 'a',
          sessionIdOnAgent: 'good',
          title: 't2',
          createdAt: 1,
          lastUsedAt: 2,
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.id)).toEqual(['good'])
  })
})

describe('AcpSessionHistoryService — setHistoryConfigOption', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage
  beforeEach(() => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
  })
  afterEach(() => {
    svc.dispose()
  })

  it('sets a fresh configOption on an entry with none', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryConfigOption(e.id, 'model', 'claude-sonnet-4-6')
    expect(svc.get(e.id)?.configOptions).toEqual({ model: 'claude-sonnet-4-6' })
  })

  it('merges into existing configOptions, preserving siblings', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryConfigOption(e.id, 'model', 'A')
    svc.setHistoryConfigOption(e.id, 'thought_level', 'high')
    expect(svc.get(e.id)?.configOptions).toEqual({ model: 'A', thought_level: 'high' })
  })

  it('overwrites the same key without duplicating it', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryConfigOption(e.id, 'model', 'A')
    svc.setHistoryConfigOption(e.id, 'model', 'B')
    expect(svc.get(e.id)?.configOptions).toEqual({ model: 'B' })
  })

  it('is a no-op for unknown ids', async () => {
    await svc.initialize()
    svc.setHistoryConfigOption('nope', 'model', 'A')
    expect(svc.list()).toEqual([])
  })

  it('skips the write when value is unchanged', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    await flushWrite()
    const before = storage.setCalls.length
    svc.setHistoryConfigOption(e.id, 'model', 'A')
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
    // Same value again — no new write.
    svc.setHistoryConfigOption(e.id, 'model', 'A')
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
  })

  it('preserves a configOptions cache when add() re-inserts the same session', async () => {
    await svc.initialize()
    const first = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't1' })
    svc.setHistoryConfigOption(first.id, 'model', 'A')
    // Re-add the same (agentId, sessionIdOnAgent) without configOptions — should
    // preserve the cache. This mirrors the touch path used by resumeSession.
    const second = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't2' })
    expect(second.configOptions).toEqual({ model: 'A' })
  })

  it('stores the friendly label alongside the value when provided', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryConfigOption(e.id, 'model', 'claude-opus-4-8', 'Opus 4.8')
    expect(svc.get(e.id)?.configOptions).toEqual({ model: 'claude-opus-4-8' })
    expect(svc.get(e.id)?.configLabels).toEqual({ model: 'Opus 4.8' })
  })

  it('writes when only the label changed (value unchanged)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryConfigOption(e.id, 'model', 'A', 'Old')
    await flushWrite()
    const before = storage.setCalls.length
    svc.setHistoryConfigOption(e.id, 'model', 'A', 'New')
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
    expect(svc.get(e.id)?.configLabels).toEqual({ model: 'New' })
  })

  it('preserves configLabels across an add() re-insert', async () => {
    await svc.initialize()
    const first = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't1' })
    svc.setHistoryConfigOption(first.id, 'reasoning_effort', 'high', 'high')
    const second = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't2' })
    expect(second.configLabels).toEqual({ reasoning_effort: 'high' })
  })
})

describe('AcpSessionHistoryService — setHistoryMcpServerNames', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage
  beforeEach(() => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
  })
  afterEach(() => {
    svc.dispose()
  })

  it('pins a whitelist on an entry with none', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryMcpServerNames(e.id, ['fs', 'docs'])
    expect(svc.get(e.id)?.mcpServerNames).toEqual(['fs', 'docs'])
  })

  it('clearing with null removes the key entirely (back to inherit)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryMcpServerNames(e.id, ['fs'])
    svc.setHistoryMcpServerNames(e.id, null)
    const entry = svc.get(e.id)!
    expect(entry.mcpServerNames).toBeUndefined()
    expect('mcpServerNames' in entry).toBe(false)
  })

  it('is a no-op for unknown ids and unchanged values', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryMcpServerNames('nope', ['fs'])
    expect(svc.get(e.id)?.mcpServerNames).toBeUndefined()
    await flushWrite()
    const before = storage.setCalls.length
    svc.setHistoryMcpServerNames(e.id, ['fs'])
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
    svc.setHistoryMcpServerNames(e.id, ['fs'])
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
  })

  it('round-trips the pin through persistence', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryMcpServerNames(e.id, ['fs'])
    await flushWrite()
    const reloaded = makeService({ storage }).svc
    await reloaded.initialize()
    expect(reloaded.get(e.id)?.mcpServerNames).toEqual(['fs'])
    reloaded.dispose()
  })

  it('rejects a malformed mcpServerNames on load (entry dropped, not a crash)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    await flushWrite()
    storage.store.set('acp.sessionHistory', {
      schemaVersion: 2,
      entries: [{ ...svc.get(e.id)!, mcpServerNames: 'fs' }],
    })
    const reloaded = makeService({ storage }).svc
    await reloaded.initialize()
    expect(reloaded.get(e.id)).toBeUndefined()
    reloaded.dispose()
  })

  it('loads v1 rows (no mcpServerNames key) as inherit', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    await flushWrite()
    const row = svc.get(e.id)! as unknown as Record<string, unknown>
    storage.store.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [row],
    })
    const reloaded = makeService({ storage }).svc
    await reloaded.initialize()
    const loaded = reloaded.get(e.id)
    expect(loaded).toBeDefined()
    expect(loaded!.mcpServerNames).toBeUndefined()
    reloaded.dispose()
  })

  it('preserves mcpServerNames across an add() re-insert', async () => {
    await svc.initialize()
    const first = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't1' })
    svc.setHistoryMcpServerNames(first.id, ['fs'])
    const second = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't2' })
    expect(second.mcpServerNames).toEqual(['fs'])
  })
})

describe('AcpSessionHistoryService — setHistoryUsage', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage
  beforeEach(() => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
  })
  afterEach(() => {
    svc.dispose()
  })

  it('sets a usage snapshot on an entry with none', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryUsage(e.id, { used: 1200, size: 100_000 })
    expect(svc.get(e.id)?.usage).toEqual({ used: 1200, size: 100_000 })
  })

  it('stores the optional cost field', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryUsage(e.id, {
      used: 500,
      size: 100_000,
      cost: { amount: 0.025, currency: 'USD' },
    })
    expect(svc.get(e.id)?.usage).toEqual({
      used: 500,
      size: 100_000,
      cost: { amount: 0.025, currency: 'USD' },
    })
  })

  it('is a no-op for unknown ids', async () => {
    await svc.initialize()
    svc.setHistoryUsage('nope', { used: 1, size: 2 })
    expect(svc.list()).toEqual([])
  })

  it('skips the write when the snapshot is unchanged', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    await flushWrite()
    const before = storage.setCalls.length
    svc.setHistoryUsage(e.id, { used: 10, size: 100 })
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
    // Identical snapshot again — no new write.
    svc.setHistoryUsage(e.id, { used: 10, size: 100 })
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
  })

  it('preserves a usage snapshot when add() re-inserts the same session', async () => {
    await svc.initialize()
    const first = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't1' })
    svc.setHistoryUsage(first.id, { used: 42, size: 100 })
    // Re-add without usage — must preserve the snapshot (resumeSession path).
    const second = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't2' })
    expect(second.usage).toEqual({ used: 42, size: 100 })
  })

  it('round-trips a usage snapshot through persistence', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'with-usage',
          agentId: 'a',
          sessionIdOnAgent: 'with-usage',
          title: 'has usage',
          createdAt: 1,
          lastUsedAt: 1,
          usage: { used: 7, size: 200, cost: { amount: 1.5, currency: 'USD' } },
        },
      ],
    })
    await svc.initialize()
    expect(svc.get('with-usage')?.usage).toEqual({
      used: 7,
      size: 200,
      cost: { amount: 1.5, currency: 'USD' },
    })
  })

  it('drops entries whose usage shape is malformed during hydration', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'bad',
          agentId: 'a',
          sessionIdOnAgent: 'bad',
          title: 't',
          createdAt: 1,
          lastUsedAt: 1,
          usage: { used: 'x', size: 2 },
        },
        {
          id: 'good',
          agentId: 'a',
          sessionIdOnAgent: 'good',
          title: 't2',
          createdAt: 1,
          lastUsedAt: 2,
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.id)).toEqual(['good'])
  })
})

describe('AcpSessionHistoryService — setHistoryPlan', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage
  beforeEach(() => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
  })
  afterEach(() => {
    svc.dispose()
  })

  it('sets a plan snapshot on an entry with none', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryPlan(e.id, [
      { content: 'step one', status: 'completed' },
      { content: 'step two', status: 'in_progress', priority: 'high' },
    ])
    expect(svc.get(e.id)?.plan).toEqual([
      { content: 'step one', status: 'completed' },
      { content: 'step two', status: 'in_progress', priority: 'high' },
    ])
  })

  it('is a no-op for unknown ids', async () => {
    await svc.initialize()
    svc.setHistoryPlan('nope', [{ content: 'x', status: 'pending' }])
    expect(svc.list()).toEqual([])
  })

  it('skips the write when the snapshot is unchanged', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    await flushWrite()
    const before = storage.setCalls.length
    svc.setHistoryPlan(e.id, [{ content: 'x', status: 'pending' }])
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
    // Identical snapshot (fresh array) — no new write.
    svc.setHistoryPlan(e.id, [{ content: 'x', status: 'pending' }])
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
  })

  it('clearing with null removes the key entirely', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
    svc.setHistoryPlan(e.id, [{ content: 'x', status: 'pending' }])
    svc.setHistoryPlan(e.id, null)
    const row = svc.get(e.id)!
    expect('plan' in row).toBe(false)
  })

  it('preserves a plan snapshot when add() re-inserts the same session', async () => {
    await svc.initialize()
    const first = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't1' })
    svc.setHistoryPlan(first.id, [{ content: 'x', status: 'in_progress' }])
    // Re-add without plan — must preserve the snapshot (resumeSession path).
    const second = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't2' })
    expect(second.plan).toEqual([{ content: 'x', status: 'in_progress' }])
  })

  it('round-trips a plan snapshot through persistence', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: 'with-plan', title: 't' })
    svc.setHistoryPlan(e.id, [
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'pending', priority: 'low' },
    ])
    await flushWrite()

    const { svc: reloaded } = makeService({ storage })
    await reloaded.initialize()
    expect(reloaded.get('with-plan')?.plan).toEqual([
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'pending', priority: 'low' },
    ])
    reloaded.dispose()
  })

  it('drops entries whose plan shape is malformed during hydration', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 3,
      entries: [
        {
          id: 'bad',
          agentId: 'a',
          sessionIdOnAgent: 'bad',
          title: 't',
          createdAt: 1,
          lastUsedAt: 1,
          plan: [{ content: 'x', status: 'not-a-status' }],
        },
        {
          id: 'good',
          agentId: 'a',
          sessionIdOnAgent: 'good',
          title: 't2',
          createdAt: 1,
          lastUsedAt: 2,
          plan: [{ content: 'y', status: 'pending' }],
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.id)).toEqual(['good'])
  })

  it('loads v2 rows (no plan key) fine — no migration needed', async () => {
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 2,
      entries: [
        {
          id: 'v2-row',
          agentId: 'a',
          sessionIdOnAgent: 'v2-row',
          title: 't',
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
    })
    await svc.initialize()
    const row = svc.get('v2-row')
    expect(row).toBeDefined()
    expect(row?.plan).toBeUndefined()
  })
})

describe('AcpSessionHistoryService — bulkMergeFromAgent', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage
  beforeEach(() => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
  })
  afterEach(() => {
    svc.dispose()
  })

  it('re-marks a rebuilt row as a side task after its row was evicted', async () => {
    // A side task's only identity marker is this row, while the forked agent
    // session is durable and keeps being reported by `session/list`. If the row
    // is evicted, the rebuilt row must still know it is a side task — otherwise
    // it surfaces as a regular session in the Sessions list (regression: side
    // tasks appearing after an editor restart).
    await svc.initialize()
    svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 'side-1',
      title: 'side',
      cwd: '/work',
      hasMessages: false,
      sideTaskOf: 'parent-1',
      sideTaskQuote: 'quoted text',
    })
    // Overflow the ceiling so the side-task row is evicted, like a busy history.
    for (let i = 0; i < 100; i++) {
      svc.add({ agentId: 'fake', sessionIdOnAgent: `s-${i}`, title: `t${i}`, cwd: '/work' })
    }
    expect(svc.get('side-1')).toBeUndefined()

    // Restart: the hydrate sweep still reports the forked session (its row was
    // never deleted on the agent side).
    svc.bulkMergeFromAgent(
      'fake',
      [
        {
          sessionId: 'side-1',
          cwd: '/work',
          title: 'side',
          updatedAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
      '/work',
      undefined,
      'worktree',
    )

    const rebuilt = svc.get('side-1')
    expect(rebuilt?.sideTaskOf).toBe('parent-1')
    expect(rebuilt?.sideTaskQuote).toBe('quoted text')
  })

  it('re-marks a rebuilt row as a side task after its row was removed', async () => {
    await svc.initialize()
    svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 'side-2',
      title: 'side',
      cwd: '/work',
      hasMessages: false,
      sideTaskOf: 'parent-1',
    })
    // Internal discard (`_onResumeFailure` drops transcriptless rows this way).
    svc.remove('side-2')
    expect(svc.get('side-2')).toBeUndefined()

    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 'side-2', cwd: '/work', title: 'side', updatedAt: null }],
      '/work',
      undefined,
      'worktree',
    )
    expect(svc.get('side-2')?.sideTaskOf).toBe('parent-1')
  })

  it('does not resurrect a user-deleted side task when a stale sweep lands afterwards', async () => {
    // Reproduces the confirmDelete=false bug: the delete RPC races an in-flight
    // `session/list` whose response was captured before the row was removed.
    // Without a tombstone the stale merge recreated the fork as a plain session
    // (no `sideTaskOf`), and opening it hit an already-deleted transcript.
    await svc.initialize()
    svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 'side-3',
      title: 'side',
      cwd: '/work',
      hasMessages: true,
      sideTaskOf: 'parent-1',
    })
    svc.removeDeleted('side-3')

    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 'side-3', cwd: '/work', title: 'side', updatedAt: null }],
      '/work',
      undefined,
      'worktree',
    )
    expect(svc.get('side-3')).toBeUndefined()
  })

  it('does not resurrect a user-deleted plain session when a stale sweep lands afterwards', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 'plain-1', title: 'plain', cwd: '/work' })
    svc.removeDeleted('plain-1')

    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 'plain-1', cwd: '/work', title: 'plain', updatedAt: null }],
      '/work',
      undefined,
      'worktree',
    )
    expect(svc.get('plain-1')).toBeUndefined()
  })

  it('does not resurrect a user-deleted session through a replace sweep', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 'side-5', title: 'side', cwd: '/work' })
    svc.removeDeleted('side-5')

    svc.replaceAgentEntries(
      'fake',
      [{ sessionId: 'side-5', cwd: '/work', title: 'side', updatedAt: null }],
      '/work',
      undefined,
      new Set<string>(),
      'worktree',
    )
    expect(svc.get('side-5')).toBeUndefined()
  })

  it('lets a genuine new session reuse a tombstoned id', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 'reused', title: 'old', cwd: '/work' })
    svc.removeDeleted('reused')

    svc.add({ agentId: 'fake', sessionIdOnAgent: 'reused', title: 'new', cwd: '/work' })
    expect(svc.get('reused')?.title).toBe('new')
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 'reused', cwd: '/work', title: 'new', updatedAt: null }],
      '/work',
      undefined,
      'worktree',
    )
    expect(svc.get('reused')?.title).toBe('new')
  })

  it('clears a tombstone when a row is rekeyed onto that id', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 'old-id', title: 'side', cwd: '/work' })
    svc.removeDeleted('new-id')
    svc.rekey('old-id', 'new-id')

    svc.remove('new-id')
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 'new-id', cwd: '/work', title: 'side', updatedAt: null }],
      '/work',
      undefined,
      'worktree',
    )
    expect(svc.get('new-id')).toBeDefined()
  })

  it('moves the durable side-task link when a row is rekeyed onto a new id', async () => {
    await svc.initialize()
    svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 'side-4',
      title: 'side',
      cwd: '/work',
      hasMessages: false,
      sideTaskOf: 'parent-1',
      sideTaskQuote: 'quoted',
    })
    svc.rekey('side-4', 'side-4-rebuilt')
    svc.remove('side-4-rebuilt')

    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 'side-4-rebuilt', cwd: '/work', title: 'side', updatedAt: null }],
      '/work',
      undefined,
      'worktree',
    )
    expect(svc.get('side-4-rebuilt')?.sideTaskOf).toBe('parent-1')
    expect(svc.get('side-4-rebuilt')?.sideTaskQuote).toBe('quoted')
  })

  it('creates fresh rows for protocol sessions that have no local match', async () => {
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'fake',
      [
        { sessionId: 's-1', cwd: '/work', title: 'one', updatedAt: '2024-01-01T00:00:00Z' },
        { sessionId: 's-2', cwd: '/work', title: 'two', updatedAt: '2024-02-01T00:00:00Z' },
      ],
      '/work',
      undefined,
      'workspace',
    )
    const list = svc.list()
    expect(list.map((e) => e.sessionIdOnAgent)).toEqual(['s-2', 's-1'])
    expect(list[0]?.title).toBe('two')
    expect(list[0]?.lastUsedAt).toBe(Date.parse('2024-02-01T00:00:00Z'))
    expect(list[0]?.cwd).toBe('/work')
  })

  it('carries the transcriptPath from the protocol session onto the entry', async () => {
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'fake',
      [
        {
          sessionId: 's-1',
          cwd: '/work',
          title: 'one',
          updatedAt: null,
          transcriptPath: '/home/u/.claude/projects/work/s-1.jsonl',
        },
      ],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get('s-1')?.transcriptPath).toBe('/home/u/.claude/projects/work/s-1.jsonl')
  })

  it('preserves an existing transcriptPath when the protocol omits it', async () => {
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'fake',
      [
        {
          sessionId: 's-1',
          cwd: '/work',
          title: 'one',
          updatedAt: null,
          transcriptPath: '/p/s-1.jsonl',
        },
      ],
      '/work',
      undefined,
      'workspace',
    )
    // A later hydrate that doesn't report the path must not wipe it.
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 'renamed', updatedAt: '2024-03-01T00:00:00Z' }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get('s-1')?.transcriptPath).toBe('/p/s-1.jsonl')
  })

  it('upserts existing rows by (agentId, sessionIdOnAgent) and keeps the local id/createdAt', async () => {
    await svc.initialize()
    const existing = svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 's-keep',
      title: 'local-title',
      cwd: '/work',
    })
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-keep', cwd: '/work', title: 'protocol-title', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    const got = svc.get(existing.id)
    expect(got?.id).toBe(existing.id)
    expect(got?.createdAt).toBe(existing.createdAt)
    expect(got?.title).toBe('protocol-title')
  })

  it('preserves configOptions when upserting from protocol', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 't' })
    svc.setHistoryConfigOption(e.id, 'model', 'claude-sonnet-4-6')
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 'renamed', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get(e.id)?.configOptions).toEqual({ model: 'claude-sonnet-4-6' })
  })

  it('keeps an AI-flagged local title over the protocol summary (compact-reset case)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 'AI Title' })
    svc.setHistoryAiTitle(e.id)
    // After /compact the agent's summary reverts to the first prompt; the merge
    // must not clobber our AI title with it.
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 'first user prompt', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get(e.id)?.title).toBe('AI Title')
    expect(svc.get(e.id)?.aiTitle).toBe(true)
  })

  it('keeps a manually-renamed local title over the protocol summary', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 'My Name' })
    svc.setHistoryManualTitle(e.id)
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 'first user prompt', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get(e.id)?.title).toBe('My Name')
    expect(svc.get(e.id)?.manualTitle).toBe(true)
  })

  it('keeps a locally derived title over the protocol summary (no session-title model case)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 'line one', cwd: '/work' })
    svc.setHistoryDerivedTitle(e.id)
    // Without a session-title model the SDK summary falls back to the newest
    // prompt at every turn end; it must not clobber the locally derived title.
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 'first user prompt', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get(e.id)?.title).toBe('line one')
    expect(svc.get(e.id)?.derivedTitle).toBe(true)
  })

  it('keeps a local title when the summary just echoes the recorded first prompt (whitespace folded)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 'line one', cwd: '/work' })
    svc.setHistoryFirstPrompt(e.id, 'line one\nline two of a long prompt')
    // The SDK folds the prompt's whitespace when it reports it as the summary;
    // without the echo guard the full prompt text would replace the local title.
    svc.bulkMergeFromAgent(
      'fake',
      [
        {
          sessionId: 's-1',
          cwd: '/work',
          title: 'line one line two of a long prompt',
          updatedAt: null,
        },
      ],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get(e.id)?.title).toBe('line one')
  })

  it('applies a genuinely new protocol title to an unflagged row (echo guard is not a blanket block)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 't', cwd: '/work' })
    svc.setHistoryFirstPrompt(e.id, 'line one\nline two of a long prompt')
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 'Refactor auth module', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get(e.id)?.title).toBe('Refactor auth module')
  })

  it('preserves a manual title + flag across re-add (resume)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 'My Name' })
    svc.setHistoryManualTitle(e.id)
    // Re-adding the same (agentId, sessionIdOnAgent) with the placeholder title
    // (as resume does) must not blow away the manual title.
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 'fake 09:00' })
    expect(svc.get(e.id)?.title).toBe('My Name')
    expect(svc.get(e.id)?.manualTitle).toBe(true)
  })

  it('lastUsedAt = max(protocol updatedAt, local lastUsedAt)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 't' })
    const localTs = e.lastUsedAt
    // Protocol reports an older timestamp — local wins.
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 't', updatedAt: '2000-01-01T00:00:00Z' }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get(e.id)?.lastUsedAt).toBe(localTs)
    // Protocol reports a newer timestamp — protocol wins.
    const future = new Date(Date.now() + 86_400_000).toISOString()
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 't', updatedAt: future }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get(e.id)?.lastUsedAt).toBe(Date.parse(future))
  })

  it('falls back to sessionId as the title when protocol returns no title', async () => {
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-blank', cwd: '/work', title: null, updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.list()[0]?.title).toBe('s-blank')
  })

  it('does not partition by agentId — different agents own different rows for the same sessionId', async () => {
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'alpha',
      [{ sessionId: 's-shared', cwd: '/work', title: 'A', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    svc.bulkMergeFromAgent(
      'beta',
      [{ sessionId: 's-shared', cwd: '/work', title: 'B', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.list()).toHaveLength(2)
    expect(
      svc
        .list()
        .map((e) => e.agentId)
        .sort(),
    ).toEqual(['alpha', 'beta'])
  })

  it('sorts the resulting list by lastUsedAt desc and truncates to MAX_ENTRIES', async () => {
    await svc.initialize()
    const big: { sessionId: string; cwd: string; title: string; updatedAt: string }[] = []
    for (let i = 0; i < 110; i++) {
      big.push({
        sessionId: `s-${i}`,
        cwd: '/work',
        title: `t-${i}`,
        updatedAt: new Date(2000_000 + i * 1000).toISOString(),
      })
    }
    svc.bulkMergeFromAgent('fake', big, '/work', undefined, 'workspace')
    expect(svc.list()).toHaveLength(100)
    // s-109 has the largest updatedAt — must be first.
    expect(svc.list()[0]?.sessionIdOnAgent).toBe('s-109')
    expect(svc.list().some((e) => e.sessionIdOnAgent === 's-0')).toBe(false)
  })

  it('is a no-op when the protocol list is empty', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-untouched', title: 't' })
    await flushWrite()
    const writesBefore = storage.setCalls.length
    svc.bulkMergeFromAgent('fake', [], '/work', undefined, 'workspace')
    await flushWrite()
    expect(storage.setCalls.length).toBe(writesBefore)
    expect(svc.list()).toHaveLength(1)
  })

  it('skips the write when nothing changed', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's', title: 'same', cwd: '/work' })
    await flushWrite()
    const writesBefore = storage.setCalls.length
    // Protocol re-reports identical title/cwd and an OLDER updatedAt → no change.
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's', cwd: e.cwd ?? '/work', title: 'same', updatedAt: '1970-01-01T00:00:00Z' }],
      '/work',
      undefined,
      'workspace',
    )
    await flushWrite()
    expect(storage.setCalls.length).toBe(writesBefore)
  })

  it('drops malformed protocol entries (empty sessionId)', async () => {
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'fake',
      [
        { sessionId: '', cwd: '/work', title: 't', updatedAt: null },
        { sessionId: 'good', cwd: '/work', title: 'ok', updatedAt: null },
      ],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.list().map((e) => e.sessionIdOnAgent)).toEqual(['good'])
  })

  it('drops protocol entries whose cwd does not match the current workspace', async () => {
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'fake',
      [
        { sessionId: 's-here', cwd: '/work', title: 'mine', updatedAt: null },
        { sessionId: 's-elsewhere', cwd: '/other', title: 'theirs', updatedAt: null },
        // Missing cwd is tolerated (the agent simply didn't report it).
        { sessionId: 's-unknown', cwd: null, title: 'maybe', updatedAt: null },
      ],
      '/work',
      undefined,
      'workspace',
    )
    const titles = svc.list().map((e) => e.title)
    expect(titles).toContain('mine')
    expect(titles).toContain('maybe')
    expect(titles).not.toContain('theirs')
  })

  it('is a no-op when currentCwd is undefined (empty window must not populate fallback bucket)', async () => {
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 'one', updatedAt: null }],
      undefined,
      undefined,
      'workspace',
    )
    expect(svc.list()).toEqual([])
  })

  it('writes authority onto fresh rows and omits it when undefined', async () => {
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-remote', cwd: '/work', title: 'remote', updatedAt: null }],
      '/work',
      'wsl+ubuntu-24.04',
      'workspace',
    )
    expect(svc.get('s-remote')?.authority).toBe('wsl+ubuntu-24.04')

    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-local', cwd: '/work', title: 'local', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.get('s-local')?.authority).toBeUndefined()
    expect('authority' in svc.get('s-local')!).toBe(false)
  })

  it('backfills authority on a legacy row that predates hydrate writing it', async () => {
    await svc.initialize()
    const existing = svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 's-legacy',
      title: 'legacy',
      cwd: '/work',
    })
    expect(existing.authority).toBeUndefined()
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-legacy', cwd: '/work', title: 'legacy', updatedAt: null }],
      '/work',
      'wsl+ubuntu-24.04',
      'workspace',
    )
    expect(svc.get('s-legacy')?.authority).toBe('wsl+ubuntu-24.04')
  })

  it('never overwrites an existing authority with a different one', async () => {
    await svc.initialize()
    const existing = svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 's-remote',
      title: 'remote',
      cwd: '/work',
      authority: 'wsl+ubuntu-24.04',
    })
    svc.bulkMergeFromAgent(
      'fake',
      [
        {
          sessionId: 's-remote',
          cwd: '/work',
          title: 'renamed',
          updatedAt: '2024-03-01T00:00:00Z',
        },
      ],
      '/work',
      'wsl+other',
      'workspace',
    )
    expect(svc.get(existing.id)?.authority).toBe('wsl+ubuntu-24.04')
  })
})

describe('AcpSessionHistoryService — replaceAgentEntries', () => {
  let svc: AcpSessionHistoryService
  beforeEach(() => {
    svc = makeService().svc
  })
  afterEach(() => {
    svc.dispose()
  })

  it('prunes stale entries that the new list no longer reports (same agent + cwd)', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-stale', title: 'stale', cwd: '/work' })
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-keep', title: 'keep', cwd: '/work' })
    svc.replaceAgentEntries(
      'fake',
      [{ sessionId: 's-keep', cwd: '/work', title: 'keep', updatedAt: null }],
      '/work',
      undefined,
      new Set<string>(),
      'workspace',
    )
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toEqual(['s-keep'])
  })

  it('protects entries listed in preserveIds even when absent from the reported list', async () => {
    await svc.initialize()
    const live = svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 's-live',
      title: 'live',
      cwd: '/work',
    })
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-stale', title: 'stale', cwd: '/work' })
    svc.replaceAgentEntries('fake', [], '/work', undefined, new Set<string>([live.id]), 'workspace')
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toEqual(['s-live'])
  })

  it('protects a just-created live session whose preserveIds set carries its agent id (codex refresh repro)', async () => {
    // Repro for "create a codex session, send a message, click Refresh → it
    // vanishes". On refresh the prune keys preserveIds against the history row's
    // id (=== sessionIdOnAgent). The live registry contributes BOTH the local
    // uuid and the agent id to preserveIds; codex's session/list may not yet
    // surface the brand-new session, so without the agent id in the set the row
    // would be pruned. The agent id must keep it.
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-just-created', title: 'new', cwd: '/work' })
    const preserve = new Set<string>(['local-uuid-of-just-created', 's-just-created'])
    svc.replaceAgentEntries('fake', [], '/work', undefined, preserve, 'workspace')
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toEqual(['s-just-created'])
  })

  it('leaves entries for other agents untouched', async () => {
    await svc.initialize()
    svc.add({ agentId: 'other', sessionIdOnAgent: 's-other', title: 'other', cwd: '/work' })
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-stale', title: 'stale', cwd: '/work' })
    svc.replaceAgentEntries('fake', [], '/work', undefined, new Set<string>(), 'workspace')
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toEqual(['s-other'])
  })

  it('leaves entries from other cwds untouched', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-other-ws', title: 'b', cwd: '/other' })
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-stale', title: 'stale', cwd: '/work' })
    svc.replaceAgentEntries('fake', [], '/work', undefined, new Set<string>(), 'workspace')
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toEqual(['s-other-ws'])
  })

  it('leaves entries with no cwd untouched (we cannot tell which workspace they belong to)', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-nocwd', title: 'nocwd' })
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-stale', title: 'stale', cwd: '/work' })
    svc.replaceAgentEntries('fake', [], '/work', undefined, new Set<string>(), 'workspace')
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toEqual(['s-nocwd'])
  })

  it('is a no-op when currentCwd is undefined (empty window)', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-keep', title: 'keep', cwd: '/work' })
    svc.replaceAgentEntries('fake', [], undefined, undefined, new Set<string>(), 'workspace')
    expect(svc.list().map((e) => e.sessionIdOnAgent)).toEqual(['s-keep'])
  })

  it('still upserts new sessions while pruning stale ones in the same call', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-stale', title: 'stale', cwd: '/work' })
    svc.replaceAgentEntries(
      'fake',
      [{ sessionId: 's-new', cwd: '/work', title: 'new', updatedAt: '2024-02-01T00:00:00Z' }],
      '/work',
      undefined,
      new Set<string>(),
      'workspace',
    )
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toEqual(['s-new'])
  })

  it('keeps a locally derived title over the reported summary', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 'line one', cwd: '/work' })
    svc.setHistoryDerivedTitle(e.id)
    svc.replaceAgentEntries(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 'first user prompt', updatedAt: null }],
      '/work',
      undefined,
      new Set<string>(),
      'workspace',
    )
    expect(svc.get(e.id)?.title).toBe('line one')
    expect(svc.get(e.id)?.derivedTitle).toBe(true)
  })
})

describe('AcpSessionHistoryService — multi-sweep replace (root + sub-root hydrates)', () => {
  let svc: AcpSessionHistoryService
  beforeEach(() => {
    svc = makeService().svc
  })
  afterEach(() => {
    svc.dispose()
  })

  it('worktree root sweep never prunes strict subdirectory rows — sub-root sweeps own them', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-sub', title: 'sub', cwd: '/work/src/client' })
    svc.replaceAgentEntries(
      'fake',
      [{ sessionId: 's-root', cwd: '/work', title: 'root', updatedAt: null }],
      '/work',
      undefined,
      new Set<string>(),
      'worktree',
    )
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toContain('s-root')
    expect(ids).toContain('s-sub')
  })

  it('worktree root sweep still prunes rows outside the workspace tree (sibling worktrees / foreign workspaces)', async () => {
    await svc.initialize()
    svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 's-stale',
      title: 'stale',
      cwd: '/other-worktree',
    })
    svc.replaceAgentEntries(
      'fake',
      [{ sessionId: 's-root', cwd: '/work', title: 'root', updatedAt: null }],
      '/work',
      undefined,
      new Set<string>(),
      'worktree',
    )
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toEqual(['s-root'])
  })

  it("'sweep' domain (sub-root hydrate) only prunes exact-cwd rows — the root and sibling rows survive", async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-root', title: 'root', cwd: '/work' })
    svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 's-lib',
      title: 'lib',
      cwd: '/work/lib',
    })
    svc.replaceAgentEntries(
      'fake',
      [
        {
          sessionId: 's-client',
          cwd: '/work/src/client',
          title: 'client',
          updatedAt: null,
        },
      ],
      '/work/src/client',
      undefined,
      new Set<string>(),
      'worktree',
      'sweep',
    )
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toContain('s-root')
    expect(ids).toContain('s-lib')
    expect(ids).toContain('s-client')
  })

  it("'sweep' domain still prunes stale rows inside its own exact cwd", async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-root', title: 'root', cwd: '/work' })
    svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 's-stale',
      title: 'stale',
      cwd: '/work/src/client',
    })
    svc.replaceAgentEntries(
      'fake',
      [
        {
          sessionId: 's-fresh',
          cwd: '/work/src/client',
          title: 'fresh',
          updatedAt: null,
        },
      ],
      '/work/src/client',
      undefined,
      new Set<string>(),
      'worktree',
      'sweep',
    )
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toContain('s-root')
    expect(ids).toContain('s-fresh')
    expect(ids).not.toContain('s-stale')
  })

  it("'sweep' domain in workspace scope behaves like the default (exact cwd)", async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-root', title: 'root', cwd: '/work' })
    svc.add({
      agentId: 'fake',
      sessionIdOnAgent: 's-stale',
      title: 'stale',
      cwd: '/work/src/client',
    })
    svc.replaceAgentEntries(
      'fake',
      [
        {
          sessionId: 's-fresh',
          cwd: '/work/src/client',
          title: 'fresh',
          updatedAt: null,
        },
      ],
      '/work/src/client',
      undefined,
      new Set<string>(),
      'workspace',
      'sweep',
    )
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toContain('s-root')
    expect(ids).toContain('s-fresh')
    expect(ids).not.toContain('s-stale')
  })

  it('all scope keeps the full-agent prune (its sweep lists every project)', async () => {
    await svc.initialize()
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-other', title: 'other', cwd: '/elsewhere' })
    svc.add({ agentId: 'fake', sessionIdOnAgent: 's-sub', title: 'sub', cwd: '/work/src/client' })
    svc.replaceAgentEntries(
      'fake',
      [{ sessionId: 's-root', cwd: '/work', title: 'root', updatedAt: null }],
      '/work',
      undefined,
      new Set<string>(),
      'all',
    )
    const ids = svc.list().map((e) => e.sessionIdOnAgent)
    expect(ids).toEqual(['s-root'])
  })

  it('workspace-scope merge never absorbs a subdirectory row — the sub-root sweep adds it separately', async () => {
    // Semantic anchor for the hydrate split: the root sweep (workspace scope)
    // only absorbs exact-cwd rows; a subdirectory session arrives via its own
    // sub-root sweep. The session list still shows both because the display
    // filter uses descendant-or-equal over the merged entries.
    await svc.initialize()
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-sub', cwd: '/work/src/client', title: 'sub', updatedAt: null }],
      '/work',
      undefined,
      'workspace',
    )
    expect(svc.list()).toEqual([])
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-sub', cwd: '/work/src/client', title: 'sub', updatedAt: null }],
      '/work/src/client',
      undefined,
      'workspace',
    )
    expect(svc.list().map((e) => e.sessionIdOnAgent)).toEqual(['s-sub'])
  })
})

describe('AcpSessionHistoryService — updateInfo', () => {
  let svc: AcpSessionHistoryService
  beforeEach(() => {
    svc = makeService().svc
  })
  afterEach(() => {
    svc.dispose()
  })

  it('patches title and bumps lastUsedAt when updatedAt is newer', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'old' })
    const future = e.lastUsedAt + 100_000
    svc.updateInfo(e.id, { title: 'new', updatedAt: future })
    const got = svc.get(e.id)
    expect(got?.title).toBe('new')
    expect(got?.lastUsedAt).toBe(future)
  })

  it('keeps lastUsedAt when patch.updatedAt is older', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'old' })
    svc.updateInfo(e.id, { updatedAt: e.lastUsedAt - 100_000 })
    expect(svc.get(e.id)?.lastUsedAt).toBe(e.lastUsedAt)
  })

  it('is a no-op for unknown ids', async () => {
    await svc.initialize()
    svc.updateInfo('nope', { title: 'x' })
    expect(svc.list()).toEqual([])
  })

  it('ignores blank-string titles', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'keep' })
    svc.updateInfo(e.id, { title: '' })
    expect(svc.get(e.id)?.title).toBe('keep')
  })

  it('does not overwrite an AI-flagged title without the explicit override', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'first prompt' })
    svc.setHistoryAiTitle(e.id)
    // The agent's session_info_update carries the SDK summary (first prompt);
    // it must not clobber the AI title. Mirrors the hydrate/upsert guards.
    svc.updateInfo(e.id, { title: 'first prompt summary' })
    expect(svc.get(e.id)?.title).toBe('first prompt')
    // …but updatedAt still applies — only the title is protected.
    const future = e.lastUsedAt + 100_000
    svc.updateInfo(e.id, { title: 'first prompt summary', updatedAt: future })
    expect(svc.get(e.id)?.lastUsedAt).toBe(future)
  })

  it('does not overwrite a manually-renamed title without the explicit override', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'first prompt' })
    svc.setHistoryManualTitle(e.id)
    svc.updateInfo(e.id, { title: 'agent summary' })
    expect(svc.get(e.id)?.title).toBe('first prompt')
  })

  it('does not overwrite a locally derived title without the explicit override', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'first prompt' })
    svc.setHistoryDerivedTitle(e.id)
    svc.updateInfo(e.id, { title: 'agent push' })
    expect(svc.get(e.id)?.title).toBe('first prompt')
  })

  it('overwriteProtectedTitle replaces a derived title (authoritative write path)', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'first prompt' })
    svc.setHistoryDerivedTitle(e.id)
    svc.updateInfo(e.id, { title: 'better title' }, { overwriteProtectedTitle: true })
    expect(svc.get(e.id)?.title).toBe('better title')
    expect(svc.get(e.id)?.derivedTitle).toBe(true)
  })

  it('overwriteProtectedTitle replaces the title on a flagged row', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'first prompt' })
    svc.setHistoryAiTitle(e.id)
    svc.updateInfo(e.id, { title: 'better title' }, { overwriteProtectedTitle: true })
    expect(svc.get(e.id)?.title).toBe('better title')
    expect(svc.get(e.id)?.aiTitle).toBe(true)
  })

  it('resorts entries when a non-head row receives a fresher updatedAt', async () => {
    await svc.initialize()
    const first = svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 'first' })
    svc.add({ agentId: 'a', sessionIdOnAgent: '2', title: 'second' })
    expect(svc.list()[0]?.id).not.toBe(first.id)
    svc.updateInfo(first.id, { updatedAt: Date.now() + 1_000_000 })
    expect(svc.list()[0]?.id).toBe(first.id)
  })
})

describe('AcpSessionHistoryService — workspace scope', () => {
  it('with a workspace open: writes go to WORKSPACE bucket', async () => {
    const storage = new FakeStorage()
    const workspace = new FakeWorkspaceService(makeFakeWorkspace('/work-a'))
    const { svc } = makeService({ storage, workspace })
    try {
      await svc.initialize()
      svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
      await flushWrite()
      expect(storage.setCalls.at(-1)?.scope).toBe(StorageScope.WORKSPACE)
    } finally {
      svc.dispose()
    }
  })

  it('with no workspace: falls back to GLOBAL bucket once the scope event fires', async () => {
    const storage = new FakeStorage()
    const workspace = new FakeWorkspaceService(null)
    const { svc } = makeService({ storage, workspace })
    try {
      const initPromise = svc.initialize()
      // Fire the scope event so _scheduleInitialLoad resolves without waiting the 500ms timeout.
      storage.fireWorkspaceScopeChange()
      await initPromise
      svc.add({ agentId: 'a', sessionIdOnAgent: '1', title: 't' })
      await flushWrite()
      const call = storage.setCalls.at(-1)
      expect(call?.scope).toBe(StorageScope.GLOBAL)
    } finally {
      svc.dispose()
    }
  })

  it('workspace swap: clears in-memory entries and reloads from the new bucket', async () => {
    const storage = new FakeStorage()
    // Pre-seed both buckets with distinct data so we can tell them apart.
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'a-only',
          agentId: 'a',
          sessionIdOnAgent: 'sa',
          title: 'from-A',
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
    })
    const workspace = new FakeWorkspaceService(makeFakeWorkspace('/work-a'))
    const { svc } = makeService({ storage, workspace })
    try {
      await svc.initialize()
      expect(svc.list().map((e) => e.title)).toEqual(['from-A'])

      // Simulate workspace B swap: storage swaps the WORKSPACE bucket atomically,
      // and fires onDidChangeWorkspaceScope.
      storage.buckets.get(StorageScope.WORKSPACE)!.clear()
      storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
        schemaVersion: 1,
        entries: [
          {
            id: 'b-only',
            agentId: 'b',
            sessionIdOnAgent: 'sb',
            title: 'from-B',
            createdAt: 1,
            lastUsedAt: 1,
          },
        ],
      })
      storage.fireWorkspaceScopeChange()
      // Wait for the async _reload to finish.
      await new Promise((r) => setTimeout(r, 20))
      expect(svc.list().map((e) => e.title)).toEqual(['from-B'])
    } finally {
      svc.dispose()
    }
  })

  it('workspace swap keeps in-memory tombstones effective', async () => {
    const storage = new FakeStorage()
    const workspace = new FakeWorkspaceService(makeFakeWorkspace('/work-a'))
    const { svc } = makeService({ storage, workspace })
    try {
      await svc.initialize()
      svc.add({ agentId: 'a', sessionIdOnAgent: 'gone', title: 't', cwd: '/work-a' })
      svc.removeDeleted('gone')

      storage.buckets.get(StorageScope.WORKSPACE)!.clear()
      storage.fireWorkspaceScopeChange()
      await new Promise((r) => setTimeout(r, 20))

      svc.bulkMergeFromAgent(
        'fake',
        [{ sessionId: 'gone', cwd: '/work-a', title: 't', updatedAt: null }],
        '/work-a',
        undefined,
        'worktree',
      )
      expect(svc.get('gone')).toBeUndefined()
    } finally {
      svc.dispose()
    }
  })

  it('write scheduled during _reload does not leak into the new bucket', async () => {
    const storage = new FakeStorage()
    const workspace = new FakeWorkspaceService(makeFakeWorkspace('/work-a'))
    const { svc } = makeService({ storage, workspace })
    try {
      await svc.initialize()
      svc.add({ agentId: 'a', sessionIdOnAgent: 'sa', title: 'from-A' })
      await flushWrite()
      const writesBefore = storage.setCalls.length

      // Trigger reload but DON'T await it; in the same tick try to add()
      // — _writeSuspended should make the add() a silent no-op for the write timer.
      const reloadPromise = (async () => {
        storage.fireWorkspaceScopeChange()
        await new Promise((r) => setTimeout(r, 20))
      })()
      svc.add({ agentId: 'a', sessionIdOnAgent: 'sa-during', title: 'should-be-suspended' })
      await reloadPromise

      // After reload completes, the suspended write should have been dropped
      // (no new setCall recorded between writesBefore and now).
      const newCalls = storage.setCalls.slice(writesBefore)
      // The only acceptable new call is the flush of pending OLD-scope state
      // performed by _reload itself, which by design targets the OLD WORKSPACE.
      for (const c of newCalls) {
        expect(c.scope).toBe(StorageScope.WORKSPACE)
      }
    } finally {
      svc.dispose()
    }
  })
})

describe('AcpSessionHistoryService — setHistoryHasMessages', () => {
  let svc: AcpSessionHistoryService

  beforeEach(async () => {
    svc = makeService().svc
    await svc.initialize()
  })

  afterEach(() => {
    svc.dispose()
  })

  it('sets hasMessages to true on a known session', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't', hasMessages: false })
    svc.setHistoryHasMessages('s1')
    expect(svc.get('s1')?.hasMessages).toBe(true)
  })

  it('is idempotent — calling multiple times keeps hasMessages true', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't', hasMessages: false })
    svc.setHistoryHasMessages('s1')
    svc.setHistoryHasMessages('s1')
    expect(svc.get('s1')?.hasMessages).toBe(true)
  })

  it('is a no-op for an unknown session id', () => {
    expect(() => svc.setHistoryHasMessages('nonexistent')).not.toThrow()
  })

  it('add with hasMessages:false preserves the field', () => {
    const entry = svc.add({ agentId: 'a', sessionIdOnAgent: 's2', title: 't', hasMessages: false })
    expect(entry.hasMessages).toBe(false)
    expect(svc.get('s2')?.hasMessages).toBe(false)
  })

  it('entries loaded from storage without hasMessages retain undefined', async () => {
    const storage = new FakeStorage()
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.sessionHistory', {
      schemaVersion: 1,
      entries: [
        {
          id: 'old-s',
          agentId: 'a',
          sessionIdOnAgent: 'old-s',
          title: 'old session',
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
    })
    const { svc: svc2 } = makeService({ storage })
    try {
      await svc2.initialize()
      expect(svc2.get('old-s')?.hasMessages).toBeUndefined()
    } finally {
      svc2.dispose()
    }
  })
})

describe('AcpSessionHistoryService — setHistoryFirstPrompt', () => {
  let svc: AcpSessionHistoryService

  beforeEach(async () => {
    svc = makeService().svc
    await svc.initialize()
  })

  afterEach(() => {
    svc.dispose()
  })

  it('records the full first prompt on a known session', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryFirstPrompt('s1', 'line one\nline two of a long prompt')
    expect(svc.get('s1')?.firstPrompt).toBe('line one\nline two of a long prompt')
  })

  it('is write-once — a later prompt does not overwrite the first', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryFirstPrompt('s1', 'first')
    svc.setHistoryFirstPrompt('s1', 'second')
    expect(svc.get('s1')?.firstPrompt).toBe('first')
  })

  it('trims surrounding whitespace and ignores blank text', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryFirstPrompt('s1', '   ')
    expect(svc.get('s1')?.firstPrompt).toBeUndefined()
    svc.setHistoryFirstPrompt('s1', '  real prompt  ')
    expect(svc.get('s1')?.firstPrompt).toBe('real prompt')
  })

  it('caps the persisted text at FIRST_PROMPT_MAX_LENGTH', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryFirstPrompt('s1', 'x'.repeat(FIRST_PROMPT_MAX_LENGTH + 500))
    expect(svc.get('s1')?.firstPrompt).toHaveLength(FIRST_PROMPT_MAX_LENGTH)
  })

  it('is a no-op for an unknown session id', () => {
    expect(() => svc.setHistoryFirstPrompt('nonexistent', 'hi')).not.toThrow()
  })

  it('add() carries firstPrompt across a re-add', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryFirstPrompt('s1', 'first prompt')
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't2' })
    expect(svc.get('s1')?.firstPrompt).toBe('first prompt')
  })
})

describe('AcpSessionHistoryService — setHistoryAiTitle', () => {
  let svc: AcpSessionHistoryService

  beforeEach(async () => {
    svc = makeService().svc
    await svc.initialize()
  })

  afterEach(() => {
    svc.dispose()
  })

  it('flags an AI title on a known session', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryAiTitle('s1')
    expect(svc.get('s1')?.aiTitle).toBe(true)
  })

  it('is a no-op for an unknown session id', () => {
    expect(() => svc.setHistoryAiTitle('nonexistent')).not.toThrow()
  })

  it('re-add preserves the AI flag and its title (resume must not reset it)', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 'AI Title' })
    svc.setHistoryAiTitle('s1')
    // resume() re-adds with the construct-time placeholder title.
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 'Fake Agent 12:00' })
    expect(svc.get('s1')?.aiTitle).toBe(true)
    expect(svc.get('s1')?.title).toBe('AI Title')
  })
})

describe('AcpSessionHistoryService — setHistoryDerivedTitle', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage

  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
    await svc.initialize()
  })

  afterEach(() => {
    svc.dispose()
  })

  it('flags a locally derived title on a known session', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 'line one' })
    svc.setHistoryDerivedTitle('s1')
    expect(svc.get('s1')?.derivedTitle).toBe(true)
  })

  it('is a no-op for an unknown session id', () => {
    expect(() => svc.setHistoryDerivedTitle('nonexistent')).not.toThrow()
    expect(svc.list()).toEqual([])
  })

  it('is idempotent — a second call does not write again', async () => {
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    await flushWrite()
    const before = storage.setCalls.length
    svc.setHistoryDerivedTitle(e.id)
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
    // Same flag again — no new write.
    svc.setHistoryDerivedTitle(e.id)
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
  })

  it('re-add preserves the derived flag and its title (resume must not reset it)', () => {
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 'line one\nline two' })
    svc.setHistoryDerivedTitle('s1')
    // resume() re-adds with the construct-time placeholder title.
    svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 'Fake Agent 12:00' })
    expect(svc.get('s1')?.derivedTitle).toBe(true)
    expect(svc.get('s1')?.title).toBe('line one\nline two')
  })
})

describe('AcpSessionHistoryService — archive / pin', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage

  beforeEach(() => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
  })

  afterEach(() => {
    svc.dispose()
  })

  it('setHistoryArchived sets the flag, and clearing removes the key entirely', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryArchived(e.id, true)
    expect(svc.get(e.id)?.archived).toBe(true)
    svc.setHistoryArchived(e.id, false)
    const entry = svc.get(e.id)!
    expect(entry.archived).toBeUndefined()
    // exactOptionalPropertyTypes: clearing must drop the key, not assign undefined.
    expect('archived' in entry).toBe(false)
  })

  it('setHistoryPinned sets the flag, and clearing removes the key entirely', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryPinned(e.id, true)
    expect(svc.get(e.id)?.pinned).toBe(true)
    svc.setHistoryPinned(e.id, false)
    const entry = svc.get(e.id)!
    expect(entry.pinned).toBeUndefined()
    expect('pinned' in entry).toBe(false)
  })

  it('is a no-op for unknown ids and unchanged values', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryArchived('nope', true)
    svc.setHistoryPinned('nope', true)
    expect(svc.get(e.id)?.archived).toBeUndefined()
    await flushWrite()
    const before = storage.setCalls.length
    svc.setHistoryArchived(e.id, true)
    svc.setHistoryPinned(e.id, true)
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
    // Same values again — no new write.
    svc.setHistoryArchived(e.id, true)
    svc.setHistoryPinned(e.id, true)
    await flushWrite()
    expect(storage.setCalls.length).toBe(before + 1)
  })

  it('re-add (resume) carries over archived and pinned', async () => {
    await svc.initialize()
    const first = svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't1' })
    svc.setHistoryArchived(first.id, true)
    svc.setHistoryPinned(first.id, true)
    const second = svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't2' })
    expect(second.archived).toBe(true)
    expect(second.pinned).toBe(true)
  })

  it('bulkMergeFromAgent preserves archived/pinned on existing rows', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'fake', sessionIdOnAgent: 's-1', title: 't', cwd: '/work' })
    svc.setHistoryArchived(e.id, true)
    svc.setHistoryPinned(e.id, true)
    svc.bulkMergeFromAgent(
      'fake',
      [{ sessionId: 's-1', cwd: '/work', title: 'renamed', updatedAt: '2024-03-01T00:00:00Z' }],
      '/work',
      undefined,
      'workspace',
    )
    const got = svc.get(e.id)
    expect(got?.archived).toBe(true)
    expect(got?.pinned).toBe(true)
  })

  it('updateInfo and touch preserve archived/pinned', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryArchived(e.id, true)
    svc.setHistoryPinned(e.id, true)
    svc.updateInfo(e.id, { title: 'new title' })
    svc.touch(e.id)
    const got = svc.get(e.id)
    expect(got?.archived).toBe(true)
    expect(got?.pinned).toBe(true)
  })

  it('round-trips archived/pinned through persistence', async () => {
    await svc.initialize()
    const e = svc.add({ agentId: 'a', sessionIdOnAgent: 's1', title: 't' })
    svc.setHistoryArchived(e.id, true)
    svc.setHistoryPinned(e.id, true)
    await flushWrite()
    const reloaded = makeService({ storage }).svc
    await reloaded.initialize()
    expect(reloaded.get(e.id)?.archived).toBe(true)
    expect(reloaded.get(e.id)?.pinned).toBe(true)
    reloaded.dispose()
  })

  it('hydrates v1/v2 rows without the flags as neither archived nor pinned', async () => {
    storage.store.set('acp.sessionHistory', {
      schemaVersion: 2,
      entries: [
        {
          id: 'old',
          agentId: 'a',
          sessionIdOnAgent: 'old',
          title: 't',
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
    })
    await svc.initialize()
    expect(svc.get('old')?.archived).toBeUndefined()
    expect(svc.get('old')?.pinned).toBeUndefined()
  })

  it('drops entries with non-boolean archived/pinned during hydration', async () => {
    storage.store.set('acp.sessionHistory', {
      schemaVersion: 2,
      entries: [
        {
          id: 'bad',
          agentId: 'a',
          sessionIdOnAgent: 'bad',
          title: 't',
          createdAt: 1,
          lastUsedAt: 1,
          archived: 'yes',
        },
        {
          id: 'bad2',
          agentId: 'a',
          sessionIdOnAgent: 'bad2',
          title: 't',
          createdAt: 1,
          lastUsedAt: 2,
          pinned: 1,
        },
        {
          id: 'good',
          agentId: 'a',
          sessionIdOnAgent: 'good',
          title: 't2',
          createdAt: 1,
          lastUsedAt: 3,
        },
      ],
    })
    await svc.initialize()
    expect(svc.list().map((e) => e.id)).toEqual(['good'])
  })
})

describe('AcpSessionHistoryService — pinned eviction', () => {
  let svc: AcpSessionHistoryService
  let storage: FakeStorage

  beforeEach(() => {
    const made = makeService()
    svc = made.svc
    storage = made.storage
  })

  afterEach(() => {
    svc.dispose()
  })

  it('pinned entries survive MAX_ENTRIES eviction (oldest unpinned go first)', async () => {
    await svc.initialize()
    for (let i = 0; i < 100; i++) {
      svc.add({ agentId: 'a', sessionIdOnAgent: `s${i}`, title: `t${i}` })
    }
    // Pin the oldest row, then overflow the cap by five.
    svc.setHistoryPinned('s0', true)
    for (let i = 100; i < 105; i++) {
      svc.add({ agentId: 'a', sessionIdOnAgent: `s${i}`, title: `t${i}` })
    }
    expect(svc.list()).toHaveLength(100)
    expect(svc.get('s0')?.pinned).toBe(true)
    // The five oldest unpinned rows were evicted instead.
    expect(svc.get('s1')).toBeUndefined()
    expect(svc.get('s5')).toBeUndefined()
    expect(svc.get('s6')).toBeDefined()
    expect(svc.get('s104')).toBeDefined()
  })

  it('caps even the pinned set at MAX_ENTRIES on load-merge', async () => {
    const entries = []
    for (let i = 0; i < 105; i++) {
      entries.push({
        id: `s${i}`,
        agentId: 'a',
        sessionIdOnAgent: `s${i}`,
        title: `t${i}`,
        createdAt: i + 1,
        lastUsedAt: i + 1,
        pinned: true,
      })
    }
    storage.store.set('acp.sessionHistory', { schemaVersion: 2, entries })
    await svc.initialize()
    expect(svc.list()).toHaveLength(100)
    // Sorted lastUsedAt desc — the newest 100 pinned rows survive.
    expect(svc.get('s104')).toBeDefined()
    expect(svc.get('s5')).toBeDefined()
    expect(svc.get('s4')).toBeUndefined()
    expect(svc.get('s0')).toBeUndefined()
  })

  it('load-merge exempts pinned rows added before initialize() finishes', async () => {
    const entries = []
    for (let i = 0; i < 100; i++) {
      entries.push({
        id: `p${i}`,
        agentId: 'a',
        sessionIdOnAgent: `p${i}`,
        title: `t${i}`,
        createdAt: i + 1,
        lastUsedAt: i + 1,
      })
    }
    storage.store.set('acp.sessionHistory', { schemaVersion: 2, entries })
    const early = svc.add({ agentId: 'a', sessionIdOnAgent: 'early', title: 'early' })
    svc.setHistoryPinned(early.id, true)
    await svc.initialize()
    // 101 merged → 100 kept; the pinned early row survives, the oldest
    // unpinned persisted row (p0, smallest lastUsedAt) is evicted.
    expect(svc.list()).toHaveLength(100)
    expect(svc.get('early')?.pinned).toBe(true)
    expect(svc.get('p0')).toBeUndefined()
    expect(svc.get('p1')).toBeDefined()
  })
})

describe('effectiveEntryAuthority', () => {
  const ident = makeUriIdentity('linux')

  it('returns entry.authority verbatim when present', () => {
    expect(effectiveEntryAuthority({ authority: 'wsl+a' }, '/w', 'wsl+b', ident)).toBe('wsl+a')
  })

  it('infers the current authority for a legacy row whose cwd matches', () => {
    expect(effectiveEntryAuthority({ cwd: '/w' }, '/w', 'wsl+b', ident)).toBe('wsl+b')
  })

  // Must agree with isForeignWorkspaceSession, which calls a subdirectory row
  // non-foreign: backfilling only exact-cwd rows would let a legacy remote
  // subdirectory row connect with no authority and spawn on the local machine.
  it('infers the current authority for a legacy row in a subdirectory', () => {
    expect(effectiveEntryAuthority({ cwd: '/w/packages/app' }, '/w', 'wsl+b', ident)).toBe('wsl+b')
  })

  it('returns undefined for a legacy row whose cwd differs', () => {
    expect(effectiveEntryAuthority({ cwd: '/other' }, '/w', 'wsl+b', ident)).toBeUndefined()
  })

  it('returns undefined for a legacy row in a sibling sharing a path prefix', () => {
    expect(effectiveEntryAuthority({ cwd: '/w-other/app' }, '/w', 'wsl+b', ident)).toBeUndefined()
  })

  it('returns undefined when the current authority is absent', () => {
    expect(effectiveEntryAuthority({ cwd: '/w' }, '/w', undefined, ident)).toBeUndefined()
  })

  it('returns undefined when either path is missing', () => {
    expect(effectiveEntryAuthority({}, '/w', 'wsl+b', ident)).toBeUndefined()
    expect(effectiveEntryAuthority({ cwd: '/w' }, undefined, 'wsl+b', ident)).toBeUndefined()
  })
})

describe('isDescendantOrEqual', () => {
  const posix = makeUriIdentity('linux')
  const win = makeUriIdentity('win32')

  it('treats an equal path as descendant-or-equal', () => {
    expect(isDescendantOrEqual(posix, '/w', '/w')).toBe(true)
  })

  it('treats a nested path as descendant', () => {
    expect(isDescendantOrEqual(posix, '/w', '/w/src/client')).toBe(true)
  })

  it('rejects a sibling that merely shares a prefix string', () => {
    expect(isDescendantOrEqual(posix, '/w', '/w-other/src')).toBe(false)
  })

  it('rejects a parent path', () => {
    expect(isDescendantOrEqual(posix, '/w/src', '/w')).toBe(false)
  })

  it('folds case on win32', () => {
    expect(isDescendantOrEqual(win, 'C:\\Work', 'c:\\work\\src')).toBe(true)
  })

  it('is false when either side is undefined', () => {
    expect(isDescendantOrEqual(posix, undefined, '/w')).toBe(false)
    expect(isDescendantOrEqual(posix, '/w', undefined)).toBe(false)
  })
})

describe('isForeignWorkspaceSession', () => {
  const ident = makeUriIdentity('linux')

  it('is not foreign for a subdirectory of the open folder', () => {
    expect(isForeignWorkspaceSession({ cwd: '/w/src/client' }, '/w', undefined, ident)).toBe(false)
  })

  it('is not foreign for the workspace root itself', () => {
    expect(isForeignWorkspaceSession({ cwd: '/w' }, '/w', undefined, ident)).toBe(false)
  })

  it('is foreign for a sibling worktree', () => {
    expect(isForeignWorkspaceSession({ cwd: '/other' }, '/w', undefined, ident)).toBe(true)
  })

  it('is foreign for the same path on another host', () => {
    expect(isForeignWorkspaceSession({ cwd: '/w', authority: 'ssh+b' }, '/w', 'ssh+a', ident)).toBe(
      true,
    )
  })

  it('is foreign for a subdirectory on another host', () => {
    expect(
      isForeignWorkspaceSession({ cwd: '/w/src', authority: 'ssh+b' }, '/w', 'ssh+a', ident),
    ).toBe(true)
  })

  it('is not foreign for a subdirectory on the same remote host', () => {
    expect(
      isForeignWorkspaceSession({ cwd: '/w/src', authority: 'ssh+a' }, '/w', 'ssh+a', ident),
    ).toBe(false)
  })

  it('attributes a legacy row with no authority but a matching cwd to this window', () => {
    expect(isForeignWorkspaceSession({ cwd: '/w' }, '/w', 'ssh+a', ident)).toBe(false)
  })

  it('attributes a legacy subdirectory row with no authority to this window', () => {
    expect(isForeignWorkspaceSession({ cwd: '/w/src' }, '/w', 'ssh+a', ident)).toBe(false)
  })

  it('treats an entry with no cwd as belonging here', () => {
    expect(isForeignWorkspaceSession({}, '/w', 'ssh+a', ident)).toBe(false)
  })

  it('treats an empty window as owning every entry', () => {
    expect(isForeignWorkspaceSession({ cwd: '/w' }, undefined, undefined, ident)).toBe(false)
  })
})

describe('collectSideTaskDescendants', () => {
  const row = (id: string, sideTaskOf?: string): AcpSessionHistoryEntry => ({
    id,
    agentId: 'fake',
    sessionIdOnAgent: id,
    title: id,
    createdAt: 1,
    lastUsedAt: 1,
    ...(sideTaskOf !== undefined ? { sideTaskOf } : {}),
  })

  it('returns just the root when it has no children', () => {
    expect(collectSideTaskDescendants([row('root', 'parent')], 'root')).toEqual(['root'])
  })

  it('walks a linear chain root first', () => {
    const entries = [row('b', 'a'), row('a', 'root'), row('root', 'parent')]
    expect(collectSideTaskDescendants(entries, 'root')).toEqual(['root', 'a', 'b'])
  })

  it('collects every sibling and grandchild exactly once', () => {
    const entries = [
      row('root', 'parent'),
      row('a', 'root'),
      row('b', 'root'),
      row('c', 'a'),
      row('d', 'b'),
    ]
    const ids = collectSideTaskDescendants(entries, 'root')
    expect([...ids].sort()).toEqual(['a', 'b', 'c', 'd', 'root'])
    expect(ids[0]).toBe('root')
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('terminates on a malformed parent cycle without repeating an id', () => {
    const entries = [row('a', 'b'), row('b', 'a')]
    const ids = collectSideTaskDescendants(entries, 'a')
    expect([...ids].sort()).toEqual(['a', 'b'])
  })

  it('ignores regular (non side task) rows', () => {
    const entries = [row('root', 'parent'), row('plain'), row('other')]
    expect(collectSideTaskDescendants(entries, 'root')).toEqual(['root'])
  })
})

describe('directSideTaskChildren', () => {
  const row = (id: string, sideTaskOf?: string, lastUsedAt = 1): AcpSessionHistoryEntry => ({
    id,
    agentId: 'fake',
    sessionIdOnAgent: id,
    title: id,
    createdAt: 1,
    lastUsedAt,
    ...(sideTaskOf !== undefined ? { sideTaskOf } : {}),
  })

  it('lists direct children only, most recently used first', () => {
    const entries = [
      row('root'),
      row('older', 'root', 1000),
      row('newer', 'root', 2000),
      row('grandchild', 'older', 3000), // deeper level belongs to `older`, not `root`
      row('other-root'),
      row('stranger', 'other-root', 4000),
    ]
    expect(directSideTaskChildren(entries, 'root').map((e) => e.id)).toEqual(['newer', 'older'])
  })

  it('returns nothing for a session with no side tasks', () => {
    expect(directSideTaskChildren([row('root'), row('plain')], 'root')).toEqual([])
  })

  it('does not reorder the caller array (render snapshots it from an observable)', () => {
    const entries = [row('older', 'root', 1000), row('newer', 'root', 2000), row('root')]
    directSideTaskChildren(entries, 'root')
    expect(entries.map((e) => e.id)).toEqual(['older', 'newer', 'root'])
  })
})

describe('sideTaskChildCounts', () => {
  const row = (id: string, sideTaskOf?: string, archived = false): AcpSessionHistoryEntry => ({
    id,
    agentId: 'fake',
    sessionIdOnAgent: id,
    title: id,
    createdAt: 1,
    lastUsedAt: 1,
    ...(sideTaskOf !== undefined ? { sideTaskOf } : {}),
    ...(archived ? { archived: true } : {}),
  })

  it('counts direct children only and keeps a per-parent entry', () => {
    const entries = [
      row('root'),
      row('older', 'root'),
      row('newer', 'root'),
      row('grandchild', 'older'),
      row('other-root'),
      row('stranger', 'other-root'),
    ]
    expect(sideTaskChildCounts(entries)).toEqual(
      new Map([
        ['root', 2],
        ['older', 1],
        ['other-root', 1],
      ]),
    )
  })

  it('ignores regular rows and returns an empty map for no entries', () => {
    expect(sideTaskChildCounts([row('root'), row('plain')])).toEqual(new Map())
    expect(sideTaskChildCounts([])).toEqual(new Map())
  })

  it('counts archived side tasks too, matching the parent chat popover', () => {
    expect(sideTaskChildCounts([row('root'), row('side', 'root', true)])).toEqual(
      new Map([['root', 1]]),
    )
  })
})

describe('sideTaskParentOf', () => {
  const row = (id: string, sideTaskOf?: string): AcpSessionHistoryEntry => ({
    id,
    agentId: 'fake',
    sessionIdOnAgent: id,
    title: id,
    createdAt: 1,
    lastUsedAt: 1,
    ...(sideTaskOf !== undefined ? { sideTaskOf } : {}),
  })

  it('resolves the row a side task was forked from', () => {
    const entries = [row('parent'), row('side', 'parent')]
    expect(sideTaskParentOf(entries, 'side')?.id).toBe('parent')
  })

  it('returns undefined for a regular session', () => {
    expect(sideTaskParentOf([row('parent'), row('plain')], 'plain')).toBeUndefined()
  })

  it('returns undefined when the parent row is gone (cascade-deleted)', () => {
    expect(sideTaskParentOf([row('side', 'parent')], 'side')).toBeUndefined()
  })
})

describe('isTranscriptlessEmptyRow', () => {
  const row = (
    id: string,
    flags: { hasMessages?: boolean; sideTaskOf?: string } = {},
  ): AcpSessionHistoryEntry => ({
    id,
    agentId: 'fake',
    sessionIdOnAgent: id,
    title: id,
    createdAt: 1,
    lastUsedAt: 1,
    ...(flags.hasMessages !== undefined ? { hasMessages: flags.hasMessages } : {}),
    ...(flags.sideTaskOf !== undefined ? { sideTaskOf: flags.sideTaskOf } : {}),
  })

  it('rebuilds a row we know was never messaged', () => {
    expect(isTranscriptlessEmptyRow(row('empty', { hasMessages: false }))).toBe(true)
  })

  it('never rebuilds a side task, even though the fork leaves it empty', () => {
    expect(
      isTranscriptlessEmptyRow(row('side', { hasMessages: false, sideTaskOf: 'parent' })),
    ).toBe(false)
  })

  it('resumes a messaged row', () => {
    expect(isTranscriptlessEmptyRow(row('used', { hasMessages: true }))).toBe(false)
  })

  it('resumes rows of unknown message count (hydrate sweep imports carry no flag)', () => {
    expect(isTranscriptlessEmptyRow(row('imported'))).toBe(false)
  })

  it('resumes when there is no row at all', () => {
    expect(isTranscriptlessEmptyRow(undefined)).toBe(false)
  })
})
