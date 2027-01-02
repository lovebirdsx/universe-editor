/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Lazily watches the project/local agent-config directories a caller has
 *  touched, so hand edits to `<cwd>/.claude` or `<cwd>/.codex` still refresh the
 *  settings panels. Watchers are created per cwd on first access and disposed
 *  with the owning service (local main process or remote server connection).
 *  When the target directory does not exist yet, the nearest existing ancestor
 *  is watched until the directory appears and the real watcher attaches.
 *--------------------------------------------------------------------------------------------*/

import { statSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  Disposable,
  Emitter,
  getPathComparisonKey,
  normalizePlatform,
  type Event,
  type ILogChannel,
  type ILogger,
} from '@universe-editor/platform'

const CLAUDE_FILES = new Set(['settings.json', 'settings.local.json'])
const CODEX_FILES = new Set(['config.toml', 'config.local.toml'])
const DEBOUNCE_MS = 150

type WatchKind = 'claude' | 'codex'

interface WatchEntry {
  readonly dir: string
  readonly files: ReadonlySet<string>
  readonly emitter: Emitter<void>
  watcher: FSWatcher | undefined
  parentWatcher: FSWatcher | undefined
  parentPath: string | undefined
  debounce: ReturnType<typeof setTimeout> | undefined
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function nearestExistingDirectory(start: string): string | undefined {
  let current = start
  for (;;) {
    if (isDirectory(current)) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

export class ScopedAgentConfigWatcher extends Disposable {
  private readonly _entries = new Map<string, WatchEntry>()
  private readonly _platform = normalizePlatform(process.platform)
  private readonly _logger: ILogger | undefined
  private _disposed = false

  private readonly _onDidChangeClaude = this._register(new Emitter<void>())
  readonly onDidChangeClaude: Event<void> = this._onDidChangeClaude.event

  private readonly _onDidChangeCodex = this._register(new Emitter<void>())
  readonly onDidChangeCodex: Event<void> = this._onDidChangeCodex.event

  constructor(logger?: { createLogger(channel: ILogChannel): ILogger }) {
    super()
    this._logger = logger?.createLogger({ id: 'scopedAgentConfig', name: 'Scoped Agent Config' })
  }

  /** Number of distinct cwd/kind watch groups currently armed. For tests. */
  get watchingCount(): number {
    return this._entries.size
  }

  watchClaude(cwd: string): void {
    this._ensureWatch(cwd, 'claude', '.claude', CLAUDE_FILES, this._onDidChangeClaude)
  }

  watchCodex(cwd: string): void {
    this._ensureWatch(cwd, 'codex', '.codex', CODEX_FILES, this._onDidChangeCodex)
  }

  private _ensureWatch(
    cwd: string,
    kind: WatchKind,
    dirName: string,
    files: ReadonlySet<string>,
    emitter: Emitter<void>,
  ): void {
    if (this._disposed) return
    const dir = join(resolve(cwd), dirName)
    const key = `${kind}\0${getPathComparisonKey(dir, this._platform)}`
    if (this._entries.has(key)) return
    const entry: WatchEntry = {
      dir,
      files,
      emitter,
      watcher: undefined,
      parentWatcher: undefined,
      parentPath: undefined,
      debounce: undefined,
    }
    this._entries.set(key, entry)
    if (!this._attachDir(key, entry)) this._attachParent(key, entry)
  }

  private _attachDir(key: string, entry: WatchEntry): boolean {
    if (this._disposed || this._entries.get(key) !== entry) return false
    let watcher: FSWatcher
    try {
      watcher = watch(entry.dir, (_event, filename) => this._onFileEvent(entry, filename))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this._logger?.warn(`scoped config watch failed for ${entry.dir}: ${(err as Error).message}`)
      }
      return false
    }
    entry.watcher = watcher
    this._closeParent(entry)
    watcher.on('error', (err) => this._onWatcherError(key, entry, watcher, err))
    return true
  }

  private _attachParent(key: string, entry: WatchEntry): void {
    if (this._disposed || this._entries.get(key) !== entry) return
    const parent = nearestExistingDirectory(dirname(entry.dir))
    if (!parent) {
      this._dropEntry(key, entry)
      return
    }
    this._closeParent(entry)
    let watcher: FSWatcher
    try {
      watcher = watch(parent, () => this._onParentEvent(key, entry))
    } catch (err) {
      this._logger?.warn(`scoped config watch failed for ${parent}: ${(err as Error).message}`)
      this._dropEntry(key, entry)
      return
    }
    entry.parentWatcher = watcher
    entry.parentPath = parent
    watcher.on('error', (err) => this._onWatcherError(key, entry, watcher, err))
    // The target directory may have appeared between the failed dir watch and this attach.
    if (isDirectory(entry.dir) && this._attachDir(key, entry)) this._scheduleFire(entry)
  }

  private _onParentEvent(key: string, entry: WatchEntry): void {
    if (this._disposed || this._entries.get(key) !== entry) return
    if (isDirectory(entry.dir)) {
      if (this._attachDir(key, entry)) this._scheduleFire(entry)
      return
    }
    const nextParent = nearestExistingDirectory(dirname(entry.dir))
    if (nextParent !== undefined && nextParent !== entry.parentPath) {
      this._attachParent(key, entry)
    }
  }

  private _onFileEvent(entry: WatchEntry, filename: string | Buffer | null): void {
    if (this._disposed) return
    if (filename && !entry.files.has(basename(filename.toString()))) return
    this._scheduleFire(entry)
  }

  private _scheduleFire(entry: WatchEntry): void {
    if (this._disposed) return
    if (entry.debounce !== undefined) clearTimeout(entry.debounce)
    entry.debounce = setTimeout(() => {
      entry.debounce = undefined
      if (this._disposed) return
      entry.emitter.fire()
    }, DEBOUNCE_MS)
  }

  private _onWatcherError(key: string, entry: WatchEntry, watcher: FSWatcher, err: Error): void {
    this._logger?.warn(`scoped config watcher error for ${entry.dir}: ${err.message}`)
    this._closeWatcher(watcher)
    if (entry.watcher === watcher) entry.watcher = undefined
    if (entry.parentWatcher === watcher) {
      entry.parentWatcher = undefined
      entry.parentPath = undefined
    }
    if (this._entries.get(key) === entry) this._dropEntry(key, entry)
  }

  private _dropEntry(key: string, entry: WatchEntry): void {
    if (entry.debounce !== undefined) {
      clearTimeout(entry.debounce)
      entry.debounce = undefined
    }
    if (entry.watcher !== undefined) {
      this._closeWatcher(entry.watcher)
      entry.watcher = undefined
    }
    this._closeParent(entry)
    if (this._entries.get(key) === entry) this._entries.delete(key)
  }

  private _closeParent(entry: WatchEntry): void {
    if (entry.parentWatcher !== undefined) {
      this._closeWatcher(entry.parentWatcher)
      entry.parentWatcher = undefined
    }
    entry.parentPath = undefined
  }

  private _closeWatcher(watcher: FSWatcher): void {
    try {
      watcher.close()
    } catch {
      // already closed
    }
  }

  override dispose(): void {
    this._disposed = true
    for (const [key, entry] of [...this._entries]) this._dropEntry(key, entry)
    this._entries.clear()
    super.dispose()
  }
}
