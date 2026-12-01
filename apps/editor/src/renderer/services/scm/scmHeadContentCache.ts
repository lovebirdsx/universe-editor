/*---------------------------------------------------------------------------------------------
 *  scmHeadContentCache — memoises `<providerId>.getHeadContent` results for the
 *  changes review editor. `git show HEAD:<path>` fully determines a file's
 *  baseline, so keying on (provider, path, HEAD) makes repeated SCM pushes and
 *  reopened review tabs free while HEAD is unchanged. In-flight requests share
 *  one promise and a bounded concurrency limiter avoids spawning a git process
 *  per changed file at once. `undefined` (command not registered yet) is never
 *  cached so the lookup can heal once the extension activates. `clear()` also
 *  invalidates in-flight fetches, so an explicit refresh cannot be overtaken by
 *  a result that started before it.
 *--------------------------------------------------------------------------------------------*/

import { createConcurrencyLimiter } from './concurrencyLimiter.js'

export type ScmHeadContentFetcher = (
  providerId: string,
  path: string,
) => Promise<string | null | undefined>

export interface ScmHeadContentCacheOptions {
  readonly maxBytes?: number
  readonly concurrency?: number
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_CONCURRENCY = 4

export class ScmHeadContentCache {
  private readonly _cache = new Map<string, string | null>()
  private readonly _inflight = new Map<string, Promise<string | null | undefined>>()
  private readonly _run: <T>(task: () => Promise<T>) => Promise<T>
  private readonly _maxBytes: number
  private _bytes = 0
  /** Bumped by clear(); an older in-flight fetch must not repopulate the cache. */
  private _epoch = 0

  constructor(
    private readonly _fetch: ScmHeadContentFetcher,
    options: ScmHeadContentCacheOptions = {},
  ) {
    this._maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this._run = createConcurrencyLimiter(options.concurrency ?? DEFAULT_CONCURRENCY)
  }

  async get(
    providerId: string,
    pathKey: string,
    headRevision: string | undefined,
    path: string,
  ): Promise<string | null | undefined> {
    const key = `${providerId}\n${pathKey}\n${headRevision ?? ''}`
    if (this._cache.has(key)) {
      const cached = this._cache.get(key)!
      this._touch(key, cached)
      return cached
    }
    const inflight = this._inflight.get(key)
    if (inflight) return inflight

    const epoch = this._epoch
    const promise = this._run(() => this._fetch(providerId, path))
      .then((value) => {
        if (epoch === this._epoch && value !== undefined) this._store(key, value)
        return value
      })
      .finally(() => {
        // A clear() may already have replaced this entry with a fresh fetch.
        if (this._inflight.get(key) === promise) this._inflight.delete(key)
      })
    this._inflight.set(key, promise)
    return promise
  }

  clear(): void {
    this._cache.clear()
    this._inflight.clear()
    this._bytes = 0
    this._epoch++
  }

  get retainedBytes(): number {
    return this._bytes
  }

  private _touch(key: string, value: string | null): void {
    this._cache.delete(key)
    this._cache.set(key, value)
  }

  private _store(key: string, value: string | null): void {
    if (this._cache.has(key)) {
      const previous = this._cache.get(key)
      if (previous) this._bytes -= previous.length
    }
    this._cache.set(key, value)
    if (value) this._bytes += value.length
    for (const [oldestKey, oldest] of this._cache) {
      if (this._bytes <= this._maxBytes || this._cache.size <= 1) break
      this._cache.delete(oldestKey)
      if (oldest) this._bytes -= oldest.length
    }
  }
}
