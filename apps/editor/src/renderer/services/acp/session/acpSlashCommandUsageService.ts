/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpSlashCommandUsageService — global, persistent store of recently-sent slash command names.
 *
 *  Stored in GLOBAL scope so usage ranks are shared across sessions, workspaces and worktrees.
 *  Entries are ordered newest-first; recording moves a command to the front.
 *--------------------------------------------------------------------------------------------*/

import {
  createDecorator,
  Disposable,
  IStorageService,
  StorageScope,
  observableValue,
  type IObservable,
  type ISettableObservable,
} from '@universe-editor/platform'
import {
  MAX_SLASH_COMMAND_USAGE_ENTRIES,
  normalizeSlashCommandName,
  parseSlashCommandUsage,
  recordSlashCommandUsage,
} from './slashCommandUsage.js'

export interface IAcpSlashCommandUsageService {
  readonly _serviceBrand: undefined
  /** Recently-sent command names, newest-first. */
  readonly entries: IObservable<readonly string[]>
  /** Record a sent command, moving it to the front. */
  record(name: string): void
}

export const IAcpSlashCommandUsageService = createDecorator<IAcpSlashCommandUsageService>(
  'acpSlashCommandUsageService',
)

export const SLASH_COMMAND_USAGE_STORAGE_KEY = 'acp.slashCommandUsage.entries'

function usageKey(name: string): string {
  return normalizeSlashCommandName(name).toLowerCase()
}

function sameUsage(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index])
}

/**
 * Local pending entries first, then persisted entries. Prevents an in-flight
 * load or a remote update from clobbering commands recorded meanwhile.
 */
function mergeUsage(local: readonly string[], persisted: readonly string[]): readonly string[] {
  const persistedKeys = new Set(persisted.map(usageKey))
  const localOnly = local.filter((entry) => !persistedKeys.has(usageKey(entry)))
  return [...localOnly, ...persisted].slice(0, MAX_SLASH_COMMAND_USAGE_ENTRIES)
}

export class AcpSlashCommandUsageService
  extends Disposable
  implements IAcpSlashCommandUsageService
{
  declare readonly _serviceBrand: undefined

  private readonly _entries: ISettableObservable<readonly string[]> = observableValue<
    readonly string[]
  >('acpSlashCommandUsage', [])

  readonly entries: IObservable<readonly string[]> = this._entries

  private _chain: Promise<void> = Promise.resolve()

  constructor(@IStorageService private readonly _storage: IStorageService) {
    super()
    this._enqueue(() => this._mergeFromStorage())
    const onDidChangeValue = this._storage.onDidChangeValue
    if (onDidChangeValue) {
      this._register(
        onDidChangeValue((change) => {
          if (change.scope !== StorageScope.GLOBAL) return
          if (change.key !== SLASH_COMMAND_USAGE_STORAGE_KEY) return
          this._enqueue(() => this._mergeFromStorage())
        }),
      )
    }
  }

  record(name: string): void {
    const current = this._entries.get()
    const next = recordSlashCommandUsage(current, name)
    if (next === current || sameUsage(next, current)) return
    this._entries.set(next, undefined)
    this._enqueue(() => this._persist())
  }

  private _enqueue(task: () => Promise<void>): void {
    this._chain = this._chain.then(task, task).catch(() => {})
  }

  private async _mergeFromStorage(): Promise<void> {
    const saved = parseSlashCommandUsage(
      await this._storage.get<unknown>(SLASH_COMMAND_USAGE_STORAGE_KEY, StorageScope.GLOBAL),
    )
    const current = this._entries.get()
    const merged = mergeUsage(current, saved)
    if (!sameUsage(merged, current)) this._entries.set(merged, undefined)
    if (!sameUsage(merged, saved)) {
      await this._storage.set(SLASH_COMMAND_USAGE_STORAGE_KEY, merged, StorageScope.GLOBAL)
    }
  }

  private async _persist(): Promise<void> {
    await this._storage.set(
      SLASH_COMMAND_USAGE_STORAGE_KEY,
      this._entries.get(),
      StorageScope.GLOBAL,
    )
  }
}
