/*---------------------------------------------------------------------------------------------
 *  RemoteConnectionIgnoreStore: durable per-authority pause state. Covers the
 *  corrupt/missing-file fallbacks, normalization, serialized writes and the
 *  in-memory mode used when no userData dir is configured.
 *--------------------------------------------------------------------------------------------*/

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ILogger } from '@universe-editor/platform'
import { mkTempDir, removeDirWithRetry } from '@universe-editor/temp-root'
import {
  REMOTE_IGNORED_AUTHORITIES_FILE_NAME,
  RemoteConnectionIgnoreStore,
} from '../remoteConnectionIgnoreStore.js'

function createLogger(): ILogger {
  const noop = (): void => undefined
  return {
    level: 0,
    onDidChangeLogLevel: () => ({ dispose: () => undefined }),
    setLevel: noop,
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    flush: noop,
  } as unknown as ILogger
}

const dirs: string[] = []

function tempUserDataDir(): string {
  const dir = mkTempDir('ue-remote-ignore-')
  dirs.push(dir)
  return dir
}

function storeFor(dir: string): RemoteConnectionIgnoreStore {
  return new RemoteConnectionIgnoreStore({
    getUserDataDir: () => dir,
    logger: createLogger(),
  })
}

function fileFor(dir: string): string {
  return join(dir, 'remote', REMOTE_IGNORED_AUTHORITIES_FILE_NAME)
}

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDirWithRetry(dir)
})

describe('RemoteConnectionIgnoreStore', () => {
  it('starts empty when the file does not exist', async () => {
    const store = storeFor(tempUserDataDir())
    await store.whenReady()
    expect(store.list()).toEqual([])
    expect(store.has('dev')).toBe(false)
    store.dispose()
  })

  it('persists across store instances', async () => {
    const dir = tempUserDataDir()
    const first = storeFor(dir)
    await first.add('dev')
    first.dispose()

    const second = storeFor(dir)
    await second.whenReady()
    expect(second.list()).toEqual(['dev'])
    expect(second.has('dev')).toBe(true)
    second.dispose()
  })

  it('normalizes WSL authorities and ignores duplicates', async () => {
    const dir = tempUserDataDir()
    const store = storeFor(dir)
    await store.add('wsl+Ubuntu')
    await store.add('wsl+ubuntu')
    await store.add('dev')
    expect(store.list()).toEqual(['wsl+ubuntu', 'dev'])
    store.dispose()
  })

  it('removes an authority durably', async () => {
    const dir = tempUserDataDir()
    const first = storeFor(dir)
    await first.add('dev')
    await first.remove('dev')
    first.dispose()

    const second = storeFor(dir)
    await second.whenReady()
    expect(second.list()).toEqual([])
    second.dispose()
  })

  it('treats a corrupt file as empty and recovers on the next write', async () => {
    const dir = tempUserDataDir()
    const file = fileFor(dir)
    await mkdir(join(dir, 'remote'), { recursive: true })
    await writeFile(file, '{not json', 'utf8')

    const store = storeFor(dir)
    await store.whenReady()
    expect(store.list()).toEqual([])
    await store.add('dev')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      authorities: ['dev'],
    })
    store.dispose()
  })

  it('discards an unknown file version', async () => {
    const dir = tempUserDataDir()
    await mkdir(join(dir, 'remote'), { recursive: true })
    await writeFile(fileFor(dir), JSON.stringify({ version: 99, authorities: ['dev'] }), 'utf8')

    const store = storeFor(dir)
    await store.whenReady()
    expect(store.list()).toEqual([])
    store.dispose()
  })

  it('keeps an empty userData dir purely in memory', async () => {
    const first = storeFor('')
    await first.add('dev')
    expect(first.list()).toEqual(['dev'])
    first.dispose()

    const second = storeFor('')
    await second.whenReady()
    expect(second.list()).toEqual([])
    second.dispose()
  })

  it('emits the full snapshot only when the set changes', async () => {
    const store = storeFor('')
    const snapshots: (readonly string[])[] = []
    store.onDidChange((authorities) => snapshots.push(authorities))
    await store.add('dev')
    await store.add('dev')
    await store.remove('dev')
    await store.remove('dev')
    expect(snapshots).toEqual([['dev'], []])
    store.dispose()
  })

  it('serializes concurrent add/remove without losing updates', async () => {
    const dir = tempUserDataDir()
    const store = storeFor(dir)
    await Promise.all([store.add('a'), store.add('b'), store.remove('a')])
    expect(store.list()).toEqual(['b'])
    store.dispose()

    const reloaded = storeFor(dir)
    await reloaded.whenReady()
    expect(reloaded.list()).toEqual(['b'])
    reloaded.dispose()
  })

  it('applies an add issued before load finishes', async () => {
    const dir = tempUserDataDir()
    await mkdir(join(dir, 'remote'), { recursive: true })
    await writeFile(fileFor(dir), JSON.stringify({ version: 1, authorities: ['old'] }), 'utf8')
    const store = storeFor(dir)
    await store.add('new')
    expect(store.list()).toEqual(['old', 'new'])
    store.dispose()
  })
})
