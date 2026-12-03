/*---------------------------------------------------------------------------------------------
 *  Shape tests for the workspace triggers.json JSON schema: the input surface mirrors
 *  TriggersConfig (version / maxConcurrentRuns / triggers[]), each source kind is covered
 *  by one of the four `oneOf` branches, and the enums match the runtime contract
 *  (`overflow`, `onMissed`, event names).
 *--------------------------------------------------------------------------------------------*/

import {
  ConfigurationRegistry,
  Emitter,
  JSONContributionRegistry,
  type IConfigurationService,
  type IJSONSchema,
} from '@universe-editor/platform'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ITriggerMainService } from '../../../shared/ipc/triggerService.js'
import {
  ELEVATED_MODE_IDS,
  TRIGGER_DEFAULTS,
  TRIGGERS_REMOTE_KEEP_ALIVE_KEY,
  TRIGGER_EVENT_NAMES,
} from '../../../shared/triggers/types.js'
import {
  TRIGGERS_SCHEMA,
  TRIGGERS_SCHEMA_FILE_MATCH,
  TriggersConfigurationContribution,
} from '../TriggersConfigurationContribution.js'

function triggerSchema(): IJSONSchema {
  const triggers = TRIGGERS_SCHEMA.properties?.['triggers']
  expect(triggers?.type).toBe('array')
  if (triggers?.items === undefined) throw new Error('triggers.items is missing')
  return triggers.items
}

function sourceTypeEnums(): readonly string[] {
  const source = triggerSchema().properties?.['source']
  return (source?.oneOf ?? []).map((branch) => {
    const type = branch.properties?.['type']
    return String(type?.enum?.[0])
  })
}

describe('triggers.json schema', () => {
  it('describes the input shape and not the parser-only `invalid` list', () => {
    expect(TRIGGERS_SCHEMA.type).toBe('object')
    expect(Object.keys(TRIGGERS_SCHEMA.properties ?? {}).sort()).toEqual([
      'maxConcurrentRuns',
      'triggers',
      'version',
    ])
    expect(TRIGGERS_SCHEMA.properties?.['version']?.enum).toEqual([1])
    expect(TRIGGERS_SCHEMA.properties?.['maxConcurrentRuns']).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 10,
    })
  })

  it('matches workspace trigger files at any depth', () => {
    expect(TRIGGERS_SCHEMA_FILE_MATCH).toBe('**/.universe-editor/triggers.json')
  })

  it('covers all four trigger sources with a type-discriminated oneOf', () => {
    expect(sourceTypeEnums()).toEqual(['manual', 'schedule', 'poll', 'event'])
    const source = triggerSchema().properties?.['source']
    expect(source?.required).toEqual(['type'])
    for (const branch of source?.oneOf ?? []) {
      expect(branch.additionalProperties).toBe(false)
    }
  })

  it('requires id / source / session on a trigger (workspace is implied by the file)', () => {
    expect(triggerSchema().required).toEqual(['id', 'source', 'session'])
    expect(triggerSchema().properties?.['workspace']).toBeUndefined()
    expect(triggerSchema().properties?.['id']?.pattern).toBe('^[a-z0-9][a-z0-9-]{0,63}$')
    expect(triggerSchema().properties?.['enabled']?.default).toBe(false)
  })

  it('mirrors the runtime overflow values', () => {
    expect(triggerSchema().properties?.['overflow']?.enum).toEqual(['queue', 'drop'])
    expect(triggerSchema().properties?.['concurrency']?.minimum).toBe(1)
    expect(triggerSchema().properties?.['concurrency']?.maximum).toBe(10)
  })

  it('lets a session set either a skill or a non-empty prompt and describes the budget', () => {
    const session = triggerSchema().properties?.['session']
    expect(session?.anyOf).toEqual([
      // A skill alone is enough; the parser also accepts an empty prompt next to it.
      { required: ['skill'] },
      {
        required: ['prompt'],
        properties: { prompt: { type: 'string', minLength: 1, pattern: '\\S' } },
      },
    ])
    // The property itself stays unconstrained: an empty prompt is legal with a skill.
    const prompt = session?.properties?.['prompt'] as
      | (IJSONSchema & { minLength?: number })
      | undefined
    expect(prompt).toMatchObject({ type: 'string' })
    expect(prompt?.minLength).toBeUndefined()
    const budget = session?.properties?.['budget']
    expect(Object.keys(budget?.properties ?? {}).sort()).toEqual([
      'approvalTimeoutMin',
      'maxCostUsd',
      'timeoutMin',
    ])
    for (const field of ['approvalTimeoutMin', 'maxCostUsd', 'timeoutMin'] as const) {
      const schema = budget?.properties?.[field] as
        | (IJSONSchema & { exclusiveMinimum?: number })
        | undefined
      expect(schema?.exclusiveMinimum).toBe(0)
    }
  })

  it('warns about elevated modes in the activation confirmation', () => {
    const mode = triggerSchema().properties?.['session']?.properties?.['mode']
    for (const id of ELEVATED_MODE_IDS) {
      expect(mode?.description).toContain(id)
    }
    expect(mode?.description).toContain('无需逐步批准')
    expect(mode?.description).not.toContain('确认高权限模式')
  })

  it('requires an event name from the runtime event list for event sources', () => {
    const event = triggerSchema().properties?.['source']?.oneOf?.find(
      (branch) => branch.properties?.['type']?.enum?.[0] === 'event',
    )
    expect(event?.required).toEqual(['type', 'event'])
    expect(event?.properties?.['event']?.enum).toEqual([...TRIGGER_EVENT_NAMES])
  })

  it('restricts the schedule to one of cron / everyMin with a missed-run policy', () => {
    const schedule = triggerSchema().properties?.['source']?.oneOf?.find(
      (branch) => branch.properties?.['type']?.enum?.[0] === 'schedule',
    )
    expect(schedule?.properties?.['onMissed']?.enum).toEqual(['skip', 'catch-up-once'])
    expect(schedule?.properties?.['onMissed']?.default).toBe('skip')
    expect(schedule?.oneOf).toEqual([{ required: ['cron'] }, { required: ['everyMin'] }])
    expect(Object.keys(schedule?.properties ?? {}).sort()).toEqual([
      'cron',
      'everyMin',
      'onMissed',
      'type',
    ])
  })

  it('requires a command fetch with the runtime timeout default for poll sources', () => {
    const poll = triggerSchema().properties?.['source']?.oneOf?.find(
      (branch) => branch.properties?.['type']?.enum?.[0] === 'poll',
    )
    expect(poll?.required).toEqual(['type', 'intervalSec', 'fetch', 'keyField'])
    expect(poll?.properties?.['intervalSec']?.minimum).toBe(30)
    expect(poll?.properties?.['intervalSec']?.type).toBe('integer')
    expect(poll?.properties?.['fetch']?.required).toEqual(['type', 'command'])
    expect(poll?.properties?.['fetch']?.properties?.['timeoutSec']?.default).toBe(60)
    expect(poll?.properties?.['fetch']?.description).toContain('items')
  })

  it('offers showSession off by default', () => {
    expect(triggerSchema().properties?.['showSession']).toMatchObject({
      type: 'boolean',
      default: false,
    })
    expect(triggerSchema().properties?.['showSession']?.description).toContain('窗口')
  })
})

interface ConfigChangeEvent {
  affectsConfiguration(section: string): boolean
}

class FakeConfig {
  private readonly _onDidChange = new Emitter<ConfigChangeEvent>()
  readonly onDidChangeConfiguration = this._onDidChange.event
  readonly values = new Map<string, unknown>()

  get<T>(key: string): T | undefined {
    return this.values.get(key) as T | undefined
  }

  fire(key: string): void {
    this._onDidChange.fire({ affectsConfiguration: (section) => section === key })
  }
}

function setupContribution(): {
  config: FakeConfig
  triggers: { setRemoteKeepAlive: ReturnType<typeof vi.fn> }
  registered: Record<string, unknown>
  disposable: { dispose(): void }
} {
  const config = new FakeConfig()
  const triggers = { setRemoteKeepAlive: vi.fn(async () => undefined) }
  let registered: Record<string, unknown> = {}
  const register = vi
    .spyOn(ConfigurationRegistry, 'registerConfiguration')
    .mockImplementation((options) => {
      registered = options as unknown as Record<string, unknown>
      return { dispose: () => undefined }
    })
  vi.spyOn(JSONContributionRegistry, 'registerSchema').mockReturnValue({ dispose: () => undefined })

  const contribution = new TriggersConfigurationContribution(
    config as unknown as IConfigurationService,
    triggers as unknown as ITriggerMainService,
  )
  expect(register).toHaveBeenCalledTimes(1)
  return { config, triggers, registered, disposable: contribution }
}

describe('triggers configuration contribution', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('registers triggers.remote.keepAlive as an opt-in boolean', () => {
    const { registered, disposable } = setupContribution()
    const properties = registered['properties'] as Record<string, Record<string, unknown>>
    expect(properties[TRIGGERS_REMOTE_KEEP_ALIVE_KEY]).toMatchObject({
      type: 'boolean',
      default: TRIGGER_DEFAULTS.remoteKeepAlive,
    })
    expect(properties[TRIGGERS_REMOTE_KEEP_ALIVE_KEY]?.['default']).toBe(false)
    disposable.dispose()
  })

  it('forwards keep-alive changes to main and normalizes non-boolean values to off', () => {
    const { config, triggers, disposable } = setupContribution()

    config.values.set(TRIGGERS_REMOTE_KEEP_ALIVE_KEY, true)
    config.fire(TRIGGERS_REMOTE_KEEP_ALIVE_KEY)
    expect(triggers.setRemoteKeepAlive).toHaveBeenLastCalledWith(true)

    config.values.set(TRIGGERS_REMOTE_KEEP_ALIVE_KEY, 'true')
    config.fire(TRIGGERS_REMOTE_KEEP_ALIVE_KEY)
    expect(triggers.setRemoteKeepAlive).toHaveBeenLastCalledWith(false)
    disposable.dispose()
  })
})
