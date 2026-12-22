/*---------------------------------------------------------------------------------------------
 *  Tests for resolveCommitReference / openCommitInGitGraph: repo selection,
 *  resolution cache + in-flight dedupe, Git Graph opening target and warnings.
 *--------------------------------------------------------------------------------------------*/

import { GitGraphCommands } from '@universe-editor/extensions-common'
import {
  getInvocationModifiers,
  Severity,
  URI,
  UriIdentityService,
} from '@universe-editor/platform'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scmViewState } from '../../../workbench/scm/scmViewState.js'
import {
  _resetCommitReferenceCacheForTests,
  openCommitInGitGraph,
  resolveCommitReference,
  type CommitReferenceDeps,
} from '../resolveCommitReference.js'

const HASH = 'f66a215921234567890abcdef1234567890abcde'
const SHORT = 'f66a2159'

interface Control {
  readonly id: string
  readonly rootUri?: string | undefined
}

function makeScm(controls: readonly Control[]): never {
  return { sourceControls: { get: () => controls } } as never
}

function setup(
  options: {
    controls?: readonly Control[]
    resolve?: (arg: unknown) => unknown
    notifications?: { notify: ReturnType<typeof vi.fn> }
  } = {},
) {
  const executeCommand = vi.fn(async (id: string, ...args: unknown[]) => {
    if (id === GitGraphCommands.resolveCommit) return options.resolve?.(args[0])
    return undefined
  })
  const deps: CommitReferenceDeps = {
    commands: { executeCommand } as never,
    scm: makeScm(options.controls ?? [{ id: 'git', rootUri: '/repo' }]),
    uriIdentity: new UriIdentityService('linux'),
    notifications: options.notifications as never,
  }
  const resolveCalls = () =>
    executeCommand.mock.calls.filter(([id]) => id === GitGraphCommands.resolveCommit)
  return { deps, executeCommand, resolveCalls }
}

beforeEach(() => {
  _resetCommitReferenceCacheForTests()
  scmViewState.setSelectedRepo(undefined)
})

afterEach(() => {
  scmViewState.setSelectedRepo(undefined)
})

describe('resolveCommitReference', () => {
  it('picks the deepest git repo containing the document', async () => {
    const { deps, resolveCalls } = setup({
      controls: [
        { id: 'git', rootUri: '/repo' },
        { id: 'git', rootUri: '/repo/sub' },
        { id: 'perforce', rootUri: '/repo/sub/deeper' },
      ],
      resolve: () => ({
        status: 'ok',
        hash: HASH,
        message: 'Fix login',
        author: 'Alice',
        date: 1700000000,
      }),
    })

    const resolution = await resolveCommitReference(
      deps,
      URI.file('/repo/sub/docs/a.md'),
      ` ${SHORT.toUpperCase()} `,
    )

    expect(resolution).toMatchObject({ status: 'ok', hash: HASH, message: 'Fix login' })
    expect(resolveCalls()).toEqual([
      [GitGraphCommands.resolveCommit, { root: '/repo/sub', ref: SHORT }],
    ])
  })

  it('ignores non-git controls and reports noRepo', async () => {
    const { deps, resolveCalls } = setup({
      controls: [{ id: 'perforce', rootUri: '/repo' }],
    })

    const resolution = await resolveCommitReference(deps, URI.file('/repo/docs/a.md'), SHORT)

    expect(resolution).toEqual({ status: 'noRepo' })
    expect(resolveCalls()).toHaveLength(0)
  })

  it('falls back to the selected git repo when the document is outside every root', async () => {
    scmViewState.setSelectedRepo('/repo-b')
    const { deps, resolveCalls } = setup({
      controls: [
        { id: 'git', rootUri: '/repo-a' },
        { id: 'git', rootUri: '/repo-b' },
      ],
      resolve: () => ({ status: 'ok', hash: HASH, message: '', author: '', date: 0 }),
    })

    await resolveCommitReference(deps, URI.file('/elsewhere/docs/a.md'), SHORT)

    expect(resolveCalls()).toEqual([
      [GitGraphCommands.resolveCommit, { root: '/repo-b', ref: SHORT }],
    ])
  })

  it('caches successful resolutions and dedupes concurrent requests', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { deps, resolveCalls } = setup({
      resolve: async () => {
        await gate
        return { status: 'ok', hash: HASH, message: 'Fix login', author: '', date: 0 }
      },
    })
    const source = URI.file('/repo/docs/a.md')

    const first = resolveCommitReference(deps, source, SHORT)
    const second = resolveCommitReference(deps, source, SHORT)
    await Promise.resolve()
    release?.()
    const [a, b] = await Promise.all([first, second])

    expect(a).toBe(b)
    expect(resolveCalls()).toHaveLength(1)
    await resolveCommitReference(deps, source, SHORT)
    expect(resolveCalls()).toHaveLength(1)
  })

  it('does not cache missing or ambiguous results', async () => {
    let attempt = 0
    const { deps, resolveCalls } = setup({
      resolve: () => {
        attempt++
        if (attempt === 1) return { status: 'ambiguous' }
        return { status: 'ok', hash: HASH, message: '', author: '', date: 0 }
      },
    })
    const source = URI.file('/repo/docs/a.md')

    expect(await resolveCommitReference(deps, source, SHORT)).toEqual({ status: 'ambiguous' })
    expect(await resolveCommitReference(deps, source, SHORT)).toMatchObject({ status: 'ok' })
    expect(resolveCalls()).toHaveLength(2)
  })

  it('turns a failing command into missing', async () => {
    const { deps } = setup({ resolve: () => Promise.reject(new Error('boom')) })

    expect(await resolveCommitReference(deps, URI.file('/repo/a.md'), SHORT)).toEqual({
      status: 'missing',
    })
  })
})

describe('openCommitInGitGraph', () => {
  const resolveOk = () => () => ({
    status: 'ok',
    hash: HASH,
    message: 'Fix login',
    author: 'Alice',
    date: 1700000000,
  })

  it('opens Git Graph with the full hash and keeps the gesture target', async () => {
    const resolution = resolveOk()
    const { deps, executeCommand } = setup({ resolve: resolution })
    const seen: Array<ReturnType<typeof getInvocationModifiers>> = []
    executeCommand.mockImplementation(async (id: string) => {
      if (id === GitGraphCommands.resolveCommit) return resolution()
      if (id === '_workbench.openGitGraph') seen.push(getInvocationModifiers())
      return undefined
    })
    const source = URI.file('/repo/docs/a.md')

    await openCommitInGitGraph(deps, source, SHORT)
    await openCommitInGitGraph(deps, source, SHORT, 'side')
    await openCommitInGitGraph(deps, source, SHORT, 'newWindow')

    expect(executeCommand).toHaveBeenCalledWith('_workbench.openGitGraph', {
      hash: HASH,
      repoRoot: '/repo',
    })
    expect(seen[0]).toBeUndefined()
    expect(seen[1]).toMatchObject({ ctrlKey: true, altKey: false })
    expect(seen[2]).toMatchObject({ altKey: true, ctrlKey: false })
  })

  it('warns when the commit is missing, ambiguous or has no repo', async () => {
    for (const status of ['missing', 'ambiguous', 'noRepo'] as const) {
      _resetCommitReferenceCacheForTests()
      const notify = vi.fn()
      const options: {
        controls?: readonly Control[]
        resolve?: (arg: unknown) => unknown
        notifications?: { notify: ReturnType<typeof vi.fn> }
      } = { notifications: { notify } }
      if (status === 'noRepo') options.controls = []
      else options.resolve = () => ({ status })
      const { deps, executeCommand } = setup(options)

      await openCommitInGitGraph(
        deps,
        status === 'noRepo' ? undefined : URI.file('/repo/docs/a.md'),
        SHORT,
      )

      expect(executeCommand).not.toHaveBeenCalledWith('_workbench.openGitGraph', expect.anything())
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          severity: Severity.Warning,
          message: expect.stringContaining(SHORT),
        }),
      )
    }
  })
})
