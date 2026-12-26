/*---------------------------------------------------------------------------------------------
 *  Tests for AutomatedSessionService: mode resolution / verification, elevated
 *  refusal, prompt dispatch, and the end-of-run hand-off (history + event).
 *--------------------------------------------------------------------------------------------*/

import { observableValue, UriIdentityService } from '@universe-editor/platform'
import type { ISettableObservable } from '@universe-editor/platform'
import { describe, expect, it, vi } from 'vitest'
import type {
  RequestPermissionRequest,
  SessionConfigOption as SdkSessionConfigOption,
} from '@agentclientprotocol/sdk'
import type { IAcpAgentRegistry } from '../../acp/acpAgentRegistry.js'
import type { AcpAutomationProfile } from '../../acp/session/acpAutomationProfile.js'
import type { IAcpSessionHistoryService } from '../../acp/session/acpSessionHistory.js'
import type {
  AcpPendingElicitation,
  AcpPendingPermission,
  AcpSessionStatus,
  AcpUsage,
  IAcpSession,
} from '../../acp/session/acpSessionModel.js'
import type { IAcpSessionService } from '../../acp/session/acpSessionService.js'
import type { TriggerRunEnd, TriggerRunRequest } from '../../../../shared/triggers/types.js'
import { TRIGGER_OUTPUT_CONTRACT_SYSTEM } from '../../../../shared/triggers/promptTemplate.js'
import { AutomatedSessionService } from '../automatedSessionService.js'
import { StubLoggerService } from '../../../__tests__/_helpers/stubLoggerService.js'

interface FakeSession {
  readonly session: IAcpSession
  readonly status: ISettableObservable<AcpSessionStatus>
  readonly configBag: ISettableObservable<readonly SdkSessionConfigOption[]>
  readonly prompts: string[]
  readonly close: ReturnType<typeof vi.fn>
  readonly cancelTurn: ReturnType<typeof vi.fn>
}

function modeOption(value: string): SdkSessionConfigOption {
  return {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: value,
    options: [{ value, name: value }],
  } as unknown as SdkSessionConfigOption
}

function makeFakeSession(
  initialMode: string,
  options: { pendingPrompt?: boolean; promptError?: string } = {},
): FakeSession {
  const status = observableValue<AcpSessionStatus>('test.status', 'idle')
  const configBag = observableValue<readonly SdkSessionConfigOption[]>('test.config', [
    modeOption(initialMode),
  ])
  const prompts: string[] = []
  const close = vi.fn(async () => undefined)
  const cancelTurn = vi.fn(async () => undefined)
  const session = {
    id: 'local-1',
    sessionIdOnAgent: observableValue<string | undefined>('test.sid', 'agent-1'),
    status: status as never,
    configOptions: configBag as never,
    usage: observableValue<AcpUsage | undefined>('test.usage', undefined) as never,
    pendingPermission: observableValue<AcpPendingPermission | undefined>(
      'test.pp',
      undefined,
    ) as never,
    pendingElicitation: observableValue<AcpPendingElicitation | undefined>(
      'test.pe',
      undefined,
    ) as never,
    backgroundTaskCount: observableValue<number>('test.bg', 0) as never,
    isDormant: observableValue<boolean>('test.isDormant', false) as never,
    whenConnected: async () => undefined,
    whenConfigOptionsSettled: async () => undefined,
    sendPrompt: async (text: string) => {
      prompts.push(text)
      status.set('running', undefined)
      if (options.promptError !== undefined) throw new Error(options.promptError)
      if (options.pendingPrompt === true) await new Promise(() => undefined)
      status.set('idle', undefined)
    },
    close,
    cancelTurn,
  } as unknown as IAcpSession
  return { session, status, configBag, prompts, close, cancelTurn }
}

interface Harness {
  readonly service: AutomatedSessionService
  readonly createSession: ReturnType<typeof vi.fn>
  readonly setAutomationResult: ReturnType<typeof vi.fn>
  readonly readFileText: ReturnType<typeof vi.fn>
  readonly writeFile: ReturnType<typeof vi.fn>
  readonly prompts: string[]
  readonly ends: TriggerRunEnd[]
}

function fakeRegistry(defaultAgentId = 'claude-code'): IAcpAgentRegistry {
  const descriptors: Record<string, unknown> = {
    'claude-code': {
      id: 'claude-code',
      name: 'Claude',
      command: 'claude',
      args: [],
      nodeEntry: 'claude',
    },
    codex: { id: 'codex', name: 'Codex', command: 'codex', args: [], nodeEntry: 'codex' },
    // A user entry (no nodeEntry) — even with a built-in id it must not inherit
    // the fork's prompt capabilities.
    'third-party': { id: 'third-party', name: 'Third Party', command: 'tp', args: [] },
  }
  return {
    defaultAgentId: () => defaultAgentId,
    get: (agentId: string) => {
      const descriptor = descriptors[agentId]
      if (descriptor === undefined) throw new Error(`unknown agent ${agentId}`)
      return descriptor
    },
  } as unknown as IAcpAgentRegistry
}

function makeHarness(
  options: {
    initialMode?: string
    resultRaw?: string
    pendingPrompt?: boolean
    promptError?: string
    writeFileError?: string
    historyError?: string
  } = {},
): Harness {
  const fake = makeFakeSession(options.initialMode ?? 'default', {
    ...(options.pendingPrompt !== undefined ? { pendingPrompt: options.pendingPrompt } : {}),
    ...(options.promptError !== undefined ? { promptError: options.promptError } : {}),
  })
  const createSession = vi.fn(async () => fake.session)
  const closeSession = vi.fn(async () => undefined)
  const sessions = { createSession, closeSession } as unknown as IAcpSessionService
  const setAutomationResult = vi.fn(() => {
    if (options.historyError !== undefined) throw new Error(options.historyError)
  })
  const history = { setAutomationResult } as unknown as IAcpSessionHistoryService
  const readFileText = vi.fn(async () => options.resultRaw ?? '{"anything":true}')
  const writeFile = vi.fn(async () => {
    if (options.writeFileError !== undefined) throw new Error(options.writeFileError)
  })
  const files = { readFileText, writeFile } as never
  const service = new AutomatedSessionService(
    sessions,
    fakeRegistry(),
    history,
    files,
    new UriIdentityService('linux'),
    new StubLoggerService(),
  )
  const ends: TriggerRunEnd[] = []
  service.onDidEndRun((end) => ends.push(end))
  return {
    service,
    createSession,
    setAutomationResult,
    readFileText,
    writeFile,
    prompts: fake.prompts,
    ends,
  }
}

function request(overrides: Partial<TriggerRunRequest> = {}): TriggerRunRequest {
  return {
    origin: {
      triggerId: 'trig',
      triggerName: 'Trigger',
      eventKey: 'event:1',
      runId: 'run-1',
    },
    cwd: '/repo',
    allowElevatedMode: false,
    showSession: false,
    prompt: 'do it',
    promptForSystemContract: 'do it (system contract)',
    eventPayload: {},
    runDir: '/userData/triggers/runs/run-1',
    budget: { maxCostUsd: 1, timeoutMin: 30, approvalTimeoutMin: 60 },
    ...overrides,
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('AutomatedSessionService.startAutomatedSession', () => {
  it('refuses an elevated requested mode without confirmation', async () => {
    const h = makeHarness()
    await expect(
      h.service.startAutomatedSession(request({ mode: 'bypassPermissions' })),
    ).rejects.toThrow(/elevated mode/)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('accepts an elevated mode once the user confirmed it', async () => {
    const h = makeHarness({ initialMode: 'bypassPermissions' })
    const result = await h.service.startAutomatedSession(
      request({ mode: 'bypassPermissions', allowElevatedMode: true }),
    )
    expect(result.sessionId).toBe('agent-1')
    expect(h.createSession).toHaveBeenCalledWith(
      'claude-code',
      expect.objectContaining({
        configDesiredOverrides: { mode: 'bypassPermissions' },
        automationProfile: expect.objectContaining({
          origin: expect.objectContaining({
            ...request().origin,
            runDir: request().runDir,
          }),
          suppressCompletionNotify: true,
          planPolicy: 'skip',
        }),
        additionalDirectories: [request().runDir],
        activate: false,
        rememberCwd: false,
      }),
    )
  })

  it('requires confirmation for plan mode (automation escalates it to bypass)', async () => {
    const h = makeHarness()
    await expect(h.service.startAutomatedSession(request({ mode: 'plan' }))).rejects.toThrow(
      /elevated mode/,
    )
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('accepts plan mode once confirmed and keeps the planning policy skip', async () => {
    const h = makeHarness({ initialMode: 'plan' })
    await h.service.startAutomatedSession(request({ mode: 'plan', allowElevatedMode: true }))
    expect(h.createSession).toHaveBeenCalledWith(
      'claude-code',
      expect.objectContaining({
        configDesiredOverrides: { mode: 'plan' },
        automationProfile: expect.objectContaining({ planPolicy: 'skip' }),
      }),
    )
  })

  it('falls back to the conservative mode for the agent', async () => {
    const h = makeHarness({ initialMode: 'default' })
    await h.service.startAutomatedSession(request())
    expect(h.createSession).toHaveBeenCalledWith(
      'claude-code',
      expect.objectContaining({ configDesiredOverrides: { mode: 'default' } }),
    )
  })

  it('uses an explicit agent / mode / model / MCP pin', async () => {
    const h = makeHarness({ initialMode: 'read-only' })
    await h.service.startAutomatedSession(
      request({
        agentId: 'codex',
        mode: 'read-only',
        model: 'gpt-x',
        mcpServerNames: ['swarm'],
      }),
    )
    expect(h.createSession).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({
        mcpServerNames: ['swarm'],
        configDesiredOverrides: { mode: 'read-only', model: 'gpt-x' },
      }),
    )
  })

  it('closes the session and rejects when the agent applied a different mode', async () => {
    const fake = makeFakeSession('plan')
    const createSession = vi.fn(async () => fake.session)
    const closeSession = vi.fn(async () => undefined)
    const service = new AutomatedSessionService(
      { createSession, closeSession } as unknown as IAcpSessionService,
      fakeRegistry(),
      { setAutomationResult: vi.fn() } as unknown as IAcpSessionHistoryService,
      { readFileText: vi.fn() } as never,
      new UriIdentityService('linux'),
      new StubLoggerService(),
    )
    await expect(service.startAutomatedSession(request({ mode: 'default' }))).rejects.toThrow(
      /mode mismatch/,
    )
    expect(closeSession).toHaveBeenCalledWith('local-1')
    expect(fake.prompts).toEqual([])
  })

  it('refuses an unknown agent when no mode was configured', async () => {
    const fake = makeFakeSession('danger-full-access')
    const createSession = vi.fn(async () => fake.session)
    const service = new AutomatedSessionService(
      { createSession } as unknown as IAcpSessionService,
      fakeRegistry('third-party'),
      { setAutomationResult: vi.fn() } as unknown as IAcpSessionHistoryService,
      { readFileText: vi.fn() } as never,
      new UriIdentityService('linux'),
      new StubLoggerService(),
    )
    await expect(service.startAutomatedSession(request())).rejects.toThrow(/未知 agent/)
    expect(createSession).not.toHaveBeenCalled()
    expect(fake.close).not.toHaveBeenCalled()
  })

  it('compares the requested and applied modes case-insensitively', async () => {
    const h = makeHarness({ initialMode: 'default' })
    const result = await h.service.startAutomatedSession(request({ mode: ' Default ' }))
    expect(result.sessionId).toBe('agent-1')
    expect(h.createSession).toHaveBeenCalledWith(
      'claude-code',
      expect.objectContaining({ configDesiredOverrides: { mode: 'Default' } }),
    )
  })

  it('dispatches the prompt after the handshake and reports the run end', async () => {
    const h = makeHarness({ resultRaw: '{"verdict":"info"}' })
    const started = await h.service.startAutomatedSession(request())
    expect(started.sessionId).toBe('agent-1')
    await flush()
    expect(h.ends).toHaveLength(1)
    expect(h.ends[0]).toMatchObject({ runId: 'run-1', sessionId: 'agent-1', outcome: 'completed' })
    expect(h.setAutomationResult).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ outcome: 'completed' }),
    )
  })

  it('sends the system-contract variant and appends it for claude', async () => {
    const h = makeHarness()
    await h.service.startAutomatedSession(request())

    const [, options] = h.createSession.mock.calls[0]!
    expect(options).toMatchObject({
      automationProfile: {
        systemPromptAppend: TRIGGER_OUTPUT_CONTRACT_SYSTEM,
        origin: { systemPromptAppend: TRIGGER_OUTPUT_CONTRACT_SYSTEM },
      },
    })
    expect(Object.hasOwn(options as object, 'systemPromptAppend')).toBe(false)
    expect(h.prompts).toEqual(['do it (system contract)'])

    const audit = String(h.writeFile.mock.calls[0]?.[1])
    expect(audit).toContain(`## System prompt append\n${TRIGGER_OUTPUT_CONTRACT_SYSTEM}`)
    expect(audit).toContain('## 首条用户消息')
    expect(audit).toContain('do it (system contract)')
    expect(audit).not.toContain('未使用')
  })

  it('keeps the contract inline for codex and agents without the capability', async () => {
    for (const requestOverride of [
      { agentId: 'codex', mode: 'default' },
      { agentId: 'third-party', mode: 'default' },
    ]) {
      const h = makeHarness()
      await h.service.startAutomatedSession(request(requestOverride))

      const [, options] = h.createSession.mock.calls[0]!
      expect(Object.hasOwn(options as object, 'systemPromptAppend')).toBe(false)
      const profile = (options as { automationProfile?: AcpAutomationProfile }).automationProfile
      expect(Object.hasOwn(profile as object, 'systemPromptAppend')).toBe(false)
      expect(Object.hasOwn(profile!.origin as object, 'systemPromptAppend')).toBe(false)
      expect(h.prompts).toEqual(['do it'])

      const audit = String(h.writeFile.mock.calls[0]?.[1])
      expect(audit).toContain('## System prompt append\n未使用（输出契约已内联到首条消息）')
      expect(audit).toContain('## 首条用户消息')
      expect(audit).toContain('do it')
    }
  })

  it('fences the audit prompt longer than backticks inside it', async () => {
    const h = makeHarness()
    await h.service.startAutomatedSession(request({ promptForSystemContract: '```\ncode\n```' }))
    const audit = String(h.writeFile.mock.calls[0]?.[1])
    expect(audit).toContain('````\n```\ncode\n```\n````')
  })

  it('saves the raw event beside the prompt audit for re-runs', async () => {
    const h = makeHarness()
    await h.service.startAutomatedSession(
      request({ eventPayload: { title: 'Bug', count: 2, critical: true } }),
    )
    const eventCall = h.writeFile.mock.calls.find(
      (call) => String(call[0]) === 'file:///userData/triggers/runs/run-1/event.json',
    )
    expect(eventCall).toBeDefined()
    expect(JSON.parse(String(eventCall?.[1]))).toMatchObject({
      version: 1,
      eventKey: 'event:1',
      payload: { title: 'Bug', count: 2, critical: true },
    })
  })

  it('still starts the run when the prompt audit cannot be written', async () => {
    const h = makeHarness({ writeFileError: 'disk full' })
    const started = await h.service.startAutomatedSession(request())
    expect(started.sessionId).toBe('agent-1')
    expect(h.prompts).toEqual(['do it (system contract)'])
    await flush()
    expect(h.ends[0]).toMatchObject({ outcome: 'completed' })
  })

  it('reports a rejected prompt as failed with the error', async () => {
    const h = makeHarness({ promptError: 'prompt bridge down' })
    await h.service.startAutomatedSession(request())
    await flush()
    expect(h.ends).toHaveLength(1)
    expect(h.ends[0]).toMatchObject({
      outcome: 'failed',
      error: 'prompt bridge down',
      sessionId: 'agent-1',
    })
    expect(h.setAutomationResult).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ outcome: 'failed' }),
    )
  })

  it('parses result.json through the default resolver', async () => {
    const h = makeHarness({ resultRaw: '{"verdict":"escalate","summary":"look"}' })
    await h.service.startAutomatedSession(request())
    await flush()
    expect(h.ends[0]).toMatchObject({ verdict: 'escalate', outcome: 'completed' })
    expect(h.setAutomationResult).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ verdict: 'escalate', outcome: 'completed' }),
    )
  })

  it('cancelRun cancels an in-flight run', async () => {
    const h = makeHarness({ pendingPrompt: true })
    await h.service.startAutomatedSession(request())
    h.service.cancelRun('run-1')
    await flush()
    expect(h.ends[0]!.outcome).toBe('cancelled')
  })

  it('rejects a duplicate run id', async () => {
    const h = makeHarness({ pendingPrompt: true })
    await h.service.startAutomatedSession(request())
    await expect(h.service.startAutomatedSession(request())).rejects.toThrow(/already started/)
  })

  it('leaves the authority unset for a local workspace and uses file URIs', async () => {
    const h = makeHarness({ resultRaw: '{"verdict":"info"}' })
    await h.service.startAutomatedSession(request())
    await flush()
    const [, options] = h.createSession.mock.calls[0]!
    expect(Object.hasOwn(options as object, 'authority')).toBe(false)
    expect(String(h.writeFile.mock.calls[0]?.[0])).toBe(
      'file:///userData/triggers/runs/run-1/prompt.md',
    )
    expect(String(h.readFileText.mock.calls[0]?.[0])).toBe(
      'file:///userData/triggers/runs/run-1/result.json',
    )
  })

  it('delegates permission decisions to the trigger path policy', async () => {
    const h = makeHarness()
    await h.service.startAutomatedSession(request())
    const [, options] = h.createSession.mock.calls[0]!
    const profile = (options as { automationProfile: AcpAutomationProfile }).automationProfile
    const permission = (kind: string, path: string): RequestPermissionRequest =>
      ({
        sessionId: 'agent-1',
        toolCall: { toolCallId: 'tc-1', title: 'write', kind, locations: [{ path }] },
        options: [
          { optionId: 'once', name: 'Once', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      }) as unknown as RequestPermissionRequest

    expect(profile.decidePermission(permission('edit', `${request().runDir}/result.json`))).toBe(
      'once',
    )
    expect(profile.decidePermission(permission('edit', '/repo/src/a.ts'))).toBeUndefined()
    expect(profile.decidePermission(permission('execute', `${request().runDir}/x`))).toBeUndefined()
  })

  it('still fires the terminal event when history bookkeeping throws', async () => {
    const h = makeHarness({ historyError: 'state write failed' })
    await h.service.startAutomatedSession(request())
    await flush()
    expect(h.setAutomationResult).toHaveBeenCalled()
    expect(h.ends).toHaveLength(1)
    expect(h.ends[0]).toMatchObject({ runId: 'run-1', outcome: 'completed' })
  })

  it('runs a remote trigger on its own authority and reads/writes the remote run dir', async () => {
    const h = makeHarness({ resultRaw: '{"verdict":"info"}' })
    const authority = 'ssh-remote+host.example.com'
    const runDir = '/home/user/triggers/runs/run-1'
    await h.service.startAutomatedSession(request({ authority, cwd: '/home/user/repo', runDir }))
    await flush()
    expect(h.createSession).toHaveBeenCalledWith(
      'claude-code',
      expect.objectContaining({
        authority,
        cwd: '/home/user/repo',
        automationProfile: expect.objectContaining({
          origin: expect.objectContaining({ runDir }),
        }),
        additionalDirectories: [runDir],
      }),
    )
    const prefix = `remote-ssh://${authority}${runDir}`
    expect(String(h.writeFile.mock.calls[0]?.[0])).toBe(`${prefix}/prompt.md`)
    expect(String(h.readFileText.mock.calls[0]?.[0])).toBe(`${prefix}/result.json`)
    expect(h.ends[0]).toMatchObject({ outcome: 'completed' })
  })
})
