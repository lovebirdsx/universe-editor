import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Memento } from '@universe-editor/extension-api'
import type { GitExecResult } from '../gitService.js'

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }))

vi.mock('../gitService.js', () => ({ gitExec: execMock }))

import { GitBaselineStore, probeGitCommit, resolveGitCommitInfo } from '../baselineStore.js'
import { pathKey } from '../pathUtil.js'

function fakeMemento(): { state: Memento; data: Record<string, unknown> } {
  const data: Record<string, unknown> = {}
  const state = {
    get<T>(key: string, defaultValue?: T): T | undefined {
      return (data[key] as T | undefined) ?? defaultValue
    },
    update(key: string, value: unknown): Promise<void> {
      data[key] = value
      return Promise.resolve()
    },
    keys(): readonly string[] {
      return Object.keys(data)
    },
  } as unknown as Memento
  return { state, data }
}

const result = (exitCode: number, stdout = '', stderr = ''): GitExecResult => ({
  stdout,
  stderr,
  exitCode,
})

/** Run a body as if on the given platform; `process.platform` is read at call time. */
function onPlatform(platform: NodeJS.Platform, body: () => void): void {
  const spy = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  try {
    body()
  } finally {
    spy.mockRestore()
  }
}

describe('GitBaselineStore', () => {
  it('persists per-root hashes and normalizes path keys on read/write/delete', () => {
    onPlatform('win32', () => {
      const { state, data } = fakeMemento()
      const store = new GitBaselineStore(state)
      const baseline = { hash: 'a'.repeat(40), shortHash: 'aaaaaaa', subject: 'first' }

      store.set('X:/Repo/', baseline)
      store.set('X:\\repo\\sub\\', { ...baseline, hash: 'b'.repeat(40) })
      expect(store.get('X:/repo')).toEqual('a'.repeat(40))
      expect(store.get('X:/repo/sub/')).toEqual('b'.repeat(40))
      expect(data['git.baselines']).toEqual({
        [pathKey('X:/repo')]: 'a'.repeat(40),
        [pathKey('X:/repo/sub')]: 'b'.repeat(40),
      })

      store.set('X:/repo', undefined)
      expect(store.get('X:/repo/')).toBeUndefined()
      expect(store.get('X:/repo/sub')).toBe('b'.repeat(40))
    })
  })

  it('keeps path keys case-sensitive off Windows', () => {
    onPlatform('linux', () => {
      const { state } = fakeMemento()
      const store = new GitBaselineStore(state)
      store.set('/Repo/', { hash: 'a'.repeat(40), shortHash: 'aaaaaaa', subject: 'first' })
      expect(store.get('/Repo')).toEqual('a'.repeat(40))
      expect(store.get('/repo')).toBeUndefined()
    })
  })

  it('ignores malformed stored entries', () => {
    const { state } = fakeMemento()
    void state.update('git.baselines', { 'x:/repo': 123, 'x:/ok': 'hash' })
    const store = new GitBaselineStore(state)
    expect(store.get('X:/repo')).toBeUndefined()
    expect(store.get('X:/ok')).toBe('hash')
  })
})

describe('resolveGitCommitInfo', () => {
  beforeEach(() => execMock.mockReset())

  it('parses the commit hash, short hash and subject', async () => {
    execMock.mockResolvedValue(result(0, `abc${'\x1f'}abc1234\x1fsubject\x1fmore\n`))
    await expect(resolveGitCommitInfo('/repo', 'HEAD')).resolves.toEqual({
      hash: 'abc',
      shortHash: 'abc1234',
      subject: 'subject\x1fmore',
    })
  })

  it('returns null when git fails', async () => {
    execMock.mockResolvedValue(result(128, '', 'fatal: bad revision'))
    await expect(resolveGitCommitInfo('/repo', 'HEAD')).resolves.toBeNull()
  })
})

describe('probeGitCommit', () => {
  beforeEach(() => execMock.mockReset())

  it('reports present when the ref resolves', async () => {
    execMock.mockResolvedValue(result(0, 'abc\n'))
    await expect(probeGitCommit('/repo', 'abc')).resolves.toBe('present')
  })

  it('reports missing for unknown revisions', async () => {
    execMock.mockResolvedValue(result(128, '', 'fatal: Needed a single revision'))
    await expect(probeGitCommit('/repo', 'deadbeef')).resolves.toBe('missing')
  })

  it('reports error for transient failures instead of missing', async () => {
    execMock.mockResolvedValue(result(128, '', 'fatal: not a git repository'))
    await expect(probeGitCommit('/repo', 'abc')).resolves.toBe('error')
    execMock.mockResolvedValue(result(-1, '', '[git timed out after 1000ms]'))
    await expect(probeGitCommit('/repo', 'abc')).resolves.toBe('error')
    execMock.mockImplementationOnce(() => Promise.reject(new Error('spawn git ENOENT')))
    await expect(probeGitCommit('/repo', 'abc')).resolves.toBe('error')
  })
})
