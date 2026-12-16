/*---------------------------------------------------------------------------------------------
 *  Tests for acpSlashCommandUsageService.ts — GLOBAL persistence, load/write
 *  ordering and cross-window sync of recently-used slash command names.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { Emitter, Event, StorageScope } from '@universe-editor/platform'
import type { IStorageService, StorageValueChange } from '@universe-editor/platform'
import {
  AcpSlashCommandUsageService,
  SLASH_COMMAND_USAGE_STORAGE_KEY,
} from '../acpSlashCommandUsageService.js'

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

class SharedStorage {
  readonly global = new Map<string, unknown>()
  private readonly clients: Array<{
    service: IStorageService
    emitter: Emitter<StorageValueChange>
  }> = []

  constructor(initial: Record<string, unknown> = {}) {
    for (const [key, value] of Object.entries(initial)) this.global.set(key, value)
  }

  createClient(): IStorageService {
    const emitter = new Emitter<StorageValueChange>()
    const service: IStorageService = {
      _serviceBrand: undefined,
      get: async <T = unknown>(key: string, scope?: StorageScope): Promise<T | undefined> => {
        if (scope !== StorageScope.GLOBAL) throw new Error('expected GLOBAL scope')
        return this.global.get(key) as T | undefined
      },
      set: async (key: string, value: unknown, scope?: StorageScope): Promise<void> => {
        if (scope !== StorageScope.GLOBAL) throw new Error('expected GLOBAL scope')
        this.global.set(key, value)
        for (const client of this.clients) {
          if (client.service === service) continue
          client.emitter.fire({ key, scope: StorageScope.GLOBAL })
        }
      },
      remove: async (key: string, scope?: StorageScope): Promise<void> => {
        if (scope !== StorageScope.GLOBAL) throw new Error('expected GLOBAL scope')
        this.global.delete(key)
      },
      onDidChangeValue: emitter.event,
      onDidChangeWorkspaceScope: Event.None,
    }
    this.clients.push({ service, emitter })
    return service
  }
}

describe('AcpSlashCommandUsageService', () => {
  it('loads persisted usage defensively, newest-first', async () => {
    const storage = new SharedStorage({
      [SLASH_COMMAND_USAGE_STORAGE_KEY]: ['/Diff', 42, '', 'diff', '$build'],
    })
    const service = new AcpSlashCommandUsageService(storage.createClient())
    await flush()
    expect(service.entries.get()).toEqual(['Diff', '$build'])
  })

  it('records a command at the front and persists it in GLOBAL scope', async () => {
    const storage = new SharedStorage()
    const service = new AcpSlashCommandUsageService(storage.createClient())
    await flush()
    service.record('/DIFF')
    expect(service.entries.get()).toEqual(['DIFF'])
    await flush()
    expect(storage.global.get(SLASH_COMMAND_USAGE_STORAGE_KEY)).toEqual(['DIFF'])
  })

  it('merges a record made before the async load completes', async () => {
    let resolveGet: ((value: unknown) => void) | undefined
    let stored: unknown
    const storage: IStorageService = {
      _serviceBrand: undefined,
      get: <T = unknown>() =>
        new Promise<T | undefined>((resolve) => {
          resolveGet = (value) => resolve(value as T | undefined)
        }),
      set: async (_key, value) => {
        stored = value
      },
      remove: async () => {},
      onDidChangeWorkspaceScope: Event.None,
    }
    const service = new AcpSlashCommandUsageService(storage)
    service.record('new')
    await Promise.resolve()
    resolveGet?.(['old'])
    await flush()
    expect(service.entries.get()).toEqual(['new', 'old'])
    expect(stored).toEqual(['new', 'old'])
  })

  it('keeps recording after a storage write failure', async () => {
    let failNext = true
    const writes: unknown[] = []
    const storage: IStorageService = {
      _serviceBrand: undefined,
      get: async () => undefined,
      set: async (_key, value) => {
        if (failNext) {
          failNext = false
          throw new Error('disk full')
        }
        writes.push(value)
      },
      remove: async () => {},
      onDidChangeWorkspaceScope: Event.None,
    }
    const service = new AcpSlashCommandUsageService(storage)
    await flush()
    service.record('first')
    await flush()
    service.record('second')
    await flush()
    expect(service.entries.get()).toEqual(['second', 'first'])
    expect(writes.at(-1)).toEqual(['second', 'first'])
  })

  it('syncs usage written by another window', async () => {
    const shared = new SharedStorage()
    const first = new AcpSlashCommandUsageService(shared.createClient())
    const second = new AcpSlashCommandUsageService(shared.createClient())
    await flush()

    first.record('diff')
    await flush()
    expect(second.entries.get()).toEqual(['diff'])
  })
})
