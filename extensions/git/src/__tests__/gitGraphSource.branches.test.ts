import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitExecResult } from '../gitService.js'

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }))

vi.mock('../gitService.js', () => ({ gitExec: execMock, gitExecBinary: vi.fn() }))

import { FIELD } from '../gitLogStream.js'
import { listBranches, loadGraphMetadata } from '../gitGraphSource.js'

const ok = (stdout: string): GitExecResult => ({ stdout, stderr: '', exitCode: 0 })
const fail = (): GitExecResult => ({ stdout: '', stderr: 'error', exitCode: 128 })

const H1 = '1'.repeat(40)
const H2 = '2'.repeat(40)

function branchLine(refName: string, tip: string, date: number, upstream = ''): string {
  return [refName, tip, String(date), upstream].join(FIELD)
}

describe('listBranches', () => {
  beforeEach(() => execMock.mockReset())
  afterEach(() => vi.restoreAllMocks())

  it('lists local and remote branches with tip metadata, excluding symbolic HEAD refs', async () => {
    execMock.mockImplementation((args: readonly string[]) => {
      if (args[0] === 'for-each-ref') {
        return Promise.resolve(
          ok(
            [
              branchLine('refs/heads/main', H1, 200, 'refs/remotes/origin/main'),
              branchLine('refs/heads/feature/a', H2, 100),
              branchLine('refs/heads/local-track', H1, 150, 'refs/heads/main'),
              branchLine('refs/remotes/origin/main', H1, 200),
              branchLine('refs/remotes/origin/HEAD', H1, 200),
            ].join('\n') + '\n',
          ),
        )
      }
      if (args[0] === 'symbolic-ref') return Promise.resolve(ok('main\n'))
      return Promise.resolve(ok(''))
    })

    const branches = await listBranches('/repo')
    expect(branches.map((b) => b.fullName)).toEqual([
      'refs/heads/main',
      'refs/remotes/origin/main',
      'refs/heads/local-track',
      'refs/heads/feature/a',
    ])
    expect(branches[0]).toMatchObject({
      name: 'main',
      kind: 'local',
      tip: H1,
      committerDate: 200,
      upstream: 'refs/remotes/origin/main',
      isHead: true,
    })
    expect(branches[1]).toMatchObject({
      name: 'origin/main',
      kind: 'remote',
      upstream: null,
      isHead: false,
    })
    expect(branches[2]).toMatchObject({
      name: 'local-track',
      upstream: 'refs/heads/main',
      isHead: false,
    })
    expect(branches[3]).toMatchObject({
      name: 'feature/a',
      committerDate: 100,
      upstream: null,
      isHead: false,
    })
  })

  it('rejects when git fails instead of reporting an empty branch list', async () => {
    execMock.mockResolvedValue(fail())
    await expect(listBranches('/repo')).rejects.toThrow('error')
  })
})

describe('loadGraphMetadata branch filter', () => {
  beforeEach(() => execMock.mockReset())
  afterEach(() => vi.restoreAllMocks())

  it('prunes unselected branch badges and skips stashes', async () => {
    execMock.mockImplementation((args: readonly string[]) => {
      if (args[0] === 'for-each-ref') {
        return Promise.resolve(
          ok(
            [
              [H1, 'refs/heads/main', ''],
              [H1, 'refs/remotes/origin/main', ''],
              [H2, 'refs/heads/feature/x', ''],
              [H2, 'refs/remotes/origin/feature/x', ''],
              [H1, 'refs/tags/v1', ''],
            ]
              .map((row) => row.join(FIELD))
              .join('\n'),
          ),
        )
      }
      if (args[0] === 'rev-parse') return Promise.resolve(ok(`${H1}\n`))
      if (args[0] === 'symbolic-ref') return Promise.resolve(ok('main\n'))
      if (args[0] === 'status') return Promise.resolve(ok(' M file.ts\n'))
      if (args[0] === 'worktree') return Promise.resolve(fail())
      return Promise.resolve(ok(''))
    })

    const meta = await loadGraphMetadata('/repo', {
      branchRefs: ['refs/heads/main', 'refs/remotes/origin/main'],
    })

    expect(meta.refs.heads.get(H1)).toEqual(['main'])
    expect(meta.refs.heads.has(H2)).toBe(false)
    expect(meta.refs.remotes.get(H1)?.map((r) => r.name)).toEqual(['origin/main'])
    expect(meta.refs.remotes.has(H2)).toBe(false)
    expect(meta.refs.tags.get(H1)).toEqual([{ name: 'v1', annotated: false }])
    expect(meta.stashes).toEqual([])
    expect(execMock.mock.calls.some((c) => c[0]?.[0] === 'stash')).toBe(false)
  })
})
