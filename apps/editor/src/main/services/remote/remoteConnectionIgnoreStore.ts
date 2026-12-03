/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Persistent per-authority "user disconnected / paused" state
 *  (`<userData>/remote/ignoredAuthorities.json`). Explicit Close Connection or
 *  Stop Remote Server records an authority here; connect / retry / resume clear
 *  it. Background keep-alive must only read this store, never write it, so a
 *  network outage can never silently pause a host. An empty userData dir keeps
 *  the store in memory (tests that never touch persistence).
 *--------------------------------------------------------------------------------------------*/

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  Disposable,
  Emitter,
  normalizeRemoteAuthority,
  type Event,
  type ILogger,
} from '@universe-editor/platform'
import { writeJsonAtomic } from '../jsonConfig/atomicFile.js'

export const REMOTE_IGNORED_AUTHORITIES_FILE_NAME = 'ignoredAuthorities.json'
const FILE_VERSION = 1

interface IgnoredAuthoritiesFile {
  readonly version: 1
  readonly authorities: readonly string[]
}

export interface RemoteConnectionIgnoreStoreOptions {
  readonly getUserDataDir: () => string
  readonly logger: ILogger
}

export class RemoteConnectionIgnoreStore extends Disposable {
  private readonly _file: string | undefined
  private readonly _logger: ILogger
  private readonly _authorities = new Set<string>()
  private readonly _onDidChange = this._register(new Emitter<readonly string[]>())
  readonly onDidChange: Event<readonly string[]> = this._onDidChange.event

  private _ready: Promise<void> | undefined
  private _serial: Promise<void> = Promise.resolve()

  constructor(options: RemoteConnectionIgnoreStoreOptions) {
    super()
    this._logger = options.logger
    const dir = options.getUserDataDir()
    this._file = dir === '' ? undefined : join(dir, 'remote', REMOTE_IGNORED_AUTHORITIES_FILE_NAME)
  }

  /** Never rejects: a missing / corrupt file simply means "nothing ignored yet". */
  whenReady(): Promise<void> {
    this._ready ??= this._load()
    return this._ready
  }

  has(authority: string): boolean {
    return this._authorities.has(normalizeRemoteAuthority(authority))
  }

  /** Authorities in insertion order. */
  list(): readonly string[] {
    return [...this._authorities]
  }

  async add(authority: string): Promise<void> {
    await this.whenReady()
    const normalized = normalizeRemoteAuthority(authority)
    if (normalized === '' || this._authorities.has(normalized)) return
    this._authorities.add(normalized)
    this._publish()
    await this._write()
  }

  async remove(authority: string): Promise<void> {
    await this.whenReady()
    const normalized = normalizeRemoteAuthority(authority)
    if (!this._authorities.delete(normalized)) return
    this._publish()
    await this._write()
  }

  async clear(): Promise<void> {
    await this.whenReady()
    if (this._authorities.size === 0) return
    this._authorities.clear()
    this._publish()
    await this._write()
  }

  private async _load(): Promise<void> {
    if (this._file === undefined) return
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(this._file, 'utf8'))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        this._logger.warn(
          `${REMOTE_IGNORED_AUTHORITIES_FILE_NAME} is unreadable; starting empty: ${describeError(err)}`,
        )
      }
      return
    }
    for (const authority of normalizeIgnored(raw, this._logger)) {
      this._authorities.add(authority)
    }
  }

  private _publish(): void {
    this._onDidChange.fire(this.list())
  }

  private _write(): Promise<void> {
    if (this._file === undefined) return Promise.resolve()
    const value: IgnoredAuthoritiesFile = {
      version: FILE_VERSION,
      authorities: this.list(),
    }
    const write = (): Promise<void> => writeJsonAtomic(this._file!, value)
    this._serial = this._serial.then(write, write)
    return this._serial.catch((err: unknown) => {
      this._logger.warn(
        `cannot write ${REMOTE_IGNORED_AUTHORITIES_FILE_NAME}: ${describeError(err)}`,
      )
    })
  }
}

function normalizeIgnored(raw: unknown, logger: ILogger): string[] {
  if (typeof raw !== 'object' || raw === null) return []
  const file = raw as { version?: unknown; authorities?: unknown }
  if (file.version !== FILE_VERSION) {
    if (file.version !== undefined) {
      logger.info(
        `${REMOTE_IGNORED_AUTHORITIES_FILE_NAME} version ${String(file.version)} is obsolete; starting empty`,
      )
    }
    return []
  }
  if (!Array.isArray(file.authorities)) return []
  const result: string[] = []
  for (const entry of file.authorities) {
    if (typeof entry !== 'string') continue
    const authority = normalizeRemoteAuthority(entry)
    if (authority === '' || result.includes(authority)) continue
    result.push(authority)
  }
  return result
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
