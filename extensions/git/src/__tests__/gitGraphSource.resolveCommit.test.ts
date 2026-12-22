import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitExecResult } from '../gitService.js'

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }))

vi.mock('../gitService.js', () => ({ gitExec: execMock }))

import { resolveCommit } from '../gitGraphSource.js'

const ok = (stdout: string): GitExecResult => ({ stdout, stderr: '', exitCode: 0 })
const fail = (stderr = 'error'): GitExecResult => ({ stdout: '', stderr, exitCode: 128 })
const FULL = 'f66a215921234567890abcdef1234567890abcde'

function mockGit(overrides: { verify?: GitExecResult; show?: GitExecResult } = {}): void {
  execMock.mockImplementation((args: readonly string[]) => {
    if (args[0] === 'rev-parse') return Promise.resolve(overrides.verify ?? ok(`${FULL}\n`))
    if (args[0] === 'show') {
      return Promise.resolve(
        overrides.show ?? ok(`${FULL}\x1fAlice\x1f1700000000\x1fFix the thing\n`),
      )
    }
    return Promise.resolve(ok(''))
  })
}

describe('resolveCommit', () => {
  beforeEach(() => execMock.mockReset())
  afterEach(() => vi.restoreAllMocks())

  it('resolves a short hash to the full commit and reads its metadata', async () => {
    mockGit()
    await expect(resolveCommit('/repo', 'F66A21592')).resolves.toEqual({
      status: 'ok',
      hash: FULL,
      message: 'Fix the thing',
      author: 'Alice',
      date: 1700000000,
    })
    expect(execMock).toHaveBeenCalledWith(
      ['rev-parse', '--verify', 'f66a21592^{commit}'],
      '/repo',
      undefined,
    )
    expect(execMock).toHaveBeenCalledWith(
      ['show', '-s', `--format=%H\x1f%an\x1f%at\x1f%s`, FULL],
      '/repo',
      undefined,
    )
  })

  it('reports ambiguous when a short prefix matches several objects', async () => {
    mockGit({ verify: fail('fatal: short object ID f66a2159 is ambiguous') })
    await expect(resolveCommit('/repo', 'f66a2159')).resolves.toEqual({ status: 'ambiguous' })
  })

  it('reports missing for unknown hashes, non-commit objects and malformed input', async () => {
    await expect(resolveCommit('/repo', 'f66a21')).resolves.toEqual({ status: 'missing' })
    await expect(resolveCommit('/repo', 'not-a-hash')).resolves.toEqual({ status: 'missing' })
    expect(execMock).not.toHaveBeenCalled()

    mockGit({ verify: fail('fatal: Needed a single revision') })
    await expect(resolveCommit('/repo', 'f66a21592')).resolves.toEqual({ status: 'missing' })
  })

  it('returns missing when the metadata read fails', async () => {
    mockGit({ show: fail('fatal: bad object') })
    await expect(resolveCommit('/repo', 'f66a21592')).resolves.toEqual({ status: 'missing' })
  })
})
