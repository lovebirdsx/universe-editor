import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitExecResult } from '../gitService.js'

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }))

vi.mock('../gitService.js', () => ({ gitExec: execMock }))

import { countCommits, countUncommitted } from '../gitGraphSource.js'

const ok = (stdout: string): GitExecResult => ({ stdout, stderr: '', exitCode: 0 })
const fail = (): GitExecResult => ({ stdout: '', stderr: 'error', exitCode: 128 })

function revListArgs(): readonly string[] | undefined {
  return execMock.mock.calls.find((c) => c[0]?.[0] === 'rev-list')?.[0]
}

describe('countCommits', () => {
  beforeEach(() => execMock.mockReset())
  afterEach(() => vi.restoreAllMocks())

  it('counts the same revset as the log, honouring includeRemotes', async () => {
    execMock.mockImplementation((args: readonly string[]) => {
      if (args[0] === 'rev-parse') return Promise.resolve(ok('head\n'))
      if (args[0] === 'rev-list') return Promise.resolve(ok('2372\n'))
      return Promise.resolve(ok(''))
    })

    await expect(countCommits('/repo', { includeRemotes: true })).resolves.toBe(2372)
    expect(revListArgs()).toEqual([
      'rev-list',
      '--count',
      '--branches',
      '--tags',
      '--remotes',
      'HEAD',
    ])

    execMock.mockClear()
    execMock.mockImplementation((args: readonly string[]) => {
      if (args[0] === 'rev-parse') return Promise.resolve(ok('head\n'))
      if (args[0] === 'rev-list') return Promise.resolve(ok('12\n'))
      return Promise.resolve(ok(''))
    })
    await expect(countCommits('/repo', { includeRemotes: false })).resolves.toBe(12)
    expect(revListArgs()).toEqual(['rev-list', '--count', '--branches', '--tags', 'HEAD'])
  })

  it('counts only the selected branches when a branch filter is active', async () => {
    execMock.mockImplementation((args: readonly string[]) =>
      Promise.resolve(args[0] === 'rev-list' ? ok('7\n') : ok('')),
    )
    await expect(
      countCommits('/repo', {
        branchRefs: ['refs/heads/main', 'refs/remotes/origin/main'],
      }),
    ).resolves.toBe(7)
    expect(revListArgs()).toEqual([
      'rev-list',
      '--count',
      'refs/heads/main',
      'refs/remotes/origin/main',
    ])
  })

  it('returns 0 for an unborn repository without walking history', async () => {
    execMock.mockImplementation((args: readonly string[]) =>
      Promise.resolve(args[0] === 'rev-parse' ? fail() : ok('99\n')),
    )
    await expect(countCommits('/repo', {})).resolves.toBe(0)
    expect(execMock.mock.calls.some((c) => c[0]?.[0] === 'rev-list')).toBe(false)
  })

  it('returns 0 when git prints a non-numeric count', async () => {
    execMock.mockImplementation((args: readonly string[]) => {
      if (args[0] === 'rev-parse') return Promise.resolve(ok('head\n'))
      if (args[0] === 'rev-list') return Promise.resolve(ok('not-a-number\n'))
      return Promise.resolve(ok(''))
    })
    await expect(countCommits('/repo', {})).resolves.toBe(0)
  })
})

describe('countUncommitted', () => {
  beforeEach(() => execMock.mockReset())
  afterEach(() => vi.restoreAllMocks())

  it('counts porcelain status lines relative to HEAD without a baseline', async () => {
    execMock.mockImplementation((args: readonly string[]) =>
      Promise.resolve(args[0] === 'status' ? ok(' M a.ts\n?? b.ts\n') : ok('')),
    )
    await expect(countUncommitted('/repo', undefined)).resolves.toBe(2)
  })

  it('counts diff entries plus untracked files relative to a baseline commit', async () => {
    execMock.mockImplementation((args: readonly string[]) => {
      if (args[0] === 'diff') {
        return Promise.resolve(ok('M\0a.ts\0R100\0old.ts\0new.ts\0'))
      }
      if (args[0] === 'ls-files') return Promise.resolve(ok('u1.ts\0u2.ts\0'))
      return Promise.resolve(ok(''))
    })

    await expect(countUncommitted('/repo', undefined, 'basehash')).resolves.toBe(4)
    expect(execMock.mock.calls.find((c) => c[0]?.[0] === 'diff')?.[0]).toEqual([
      'diff',
      '--name-status',
      '--find-renames',
      '-z',
      'basehash',
      '--',
    ])
  })

  it('returns 0 when the baseline diff fails', async () => {
    execMock.mockImplementation((args: readonly string[]) =>
      Promise.resolve(args[0] === 'diff' ? fail() : ok('u1.ts\0')),
    )
    await expect(countUncommitted('/repo', undefined, 'missing')).resolves.toBe(0)
  })

  it('deduplicates paths listed more than once across diff and untracked output', async () => {
    execMock.mockImplementation((args: readonly string[]) => {
      if (args[0] === 'diff') {
        return Promise.resolve(
          ok('M\0a.ts\0M\0a.ts\0R100\0old.ts\0new.ts\0R100\0old2.ts\0new.ts\0'),
        )
      }
      if (args[0] === 'ls-files') return Promise.resolve(ok('a.ts\0u1.ts\0u1.ts\0'))
      return Promise.resolve(ok(''))
    })

    await expect(countUncommitted('/repo', undefined, 'basehash')).resolves.toBe(3)
  })
})
