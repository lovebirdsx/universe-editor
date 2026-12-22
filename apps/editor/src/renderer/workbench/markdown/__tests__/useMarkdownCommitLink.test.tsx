/*---------------------------------------------------------------------------------------------
 *  Tests for useMarkdownCommitLink: parses text before delegating to the
 *  commit resolver / opener with the document URI and gesture target.
 *--------------------------------------------------------------------------------------------*/

import type { ReactNode } from 'react'
import { renderHook } from '@testing-library/react'
import {
  ICommandService,
  INotificationService,
  IUriIdentityService,
  InstantiationService,
  ServiceCollection,
  URI,
  UriIdentityService,
} from '@universe-editor/platform'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IScmService } from '../../../services/extensions/ScmService.js'
import { useMarkdownCommitLink } from '../useMarkdownCommitLink.js'
import { ServicesContext } from '../../useService.js'

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  open: vi.fn(),
}))

vi.mock('../../../services/gitGraph/resolveCommitReference.js', () => ({
  resolveCommitReference: mocks.resolve,
  openCommitInGitGraph: mocks.open,
}))

const HASH = 'f66a215921234567890abcdef1234567890abcde'
const SOURCE = URI.file('/repo/docs/a.md')

function setup(sourceUri: URI | undefined = SOURCE) {
  const commands = { executeCommand: vi.fn() }
  const scm = { sourceControls: { get: () => [] } }
  const notifications = { notify: vi.fn() }
  const services = new ServiceCollection()
  services.set(ICommandService, commands as never)
  services.set(IScmService, scm as never)
  services.set(IUriIdentityService, new UriIdentityService('linux'))
  services.set(INotificationService, notifications as never)
  const instantiation = new InstantiationService(services)
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ServicesContext.Provider value={instantiation}>{children}</ServicesContext.Provider>
  )
  const { result } = renderHook(() => useMarkdownCommitLink(sourceUri), { wrapper })
  return { result, commands, scm, notifications }
}

beforeEach(() => {
  mocks.resolve.mockReset()
  mocks.open.mockReset()
})

describe('useMarkdownCommitLink', () => {
  it('normalizes the hash and forwards the document URI when resolving', async () => {
    const { result, commands, scm } = setup()
    mocks.resolve.mockResolvedValue({ status: 'missing' })

    const resolution = await result.current.resolve(` ${HASH.slice(0, 9).toUpperCase()} `)

    expect(resolution).toEqual({ status: 'missing' })
    expect(mocks.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ commands, scm, uriIdentity: expect.anything() }),
      SOURCE,
      HASH.slice(0, 9),
    )
  })

  it('does not resolve non-hash text', async () => {
    const { result } = setup()

    expect(await result.current.resolve('Foo.bar')).toEqual({ status: 'missing' })
    expect(mocks.resolve).not.toHaveBeenCalled()
  })

  it('opens with the requested target', () => {
    const { result, commands, scm, notifications } = setup()
    mocks.open.mockResolvedValue(undefined)

    result.current.open(' F66A2159 ', { target: 'side' })

    expect(mocks.open).toHaveBeenCalledWith(
      expect.objectContaining({ commands, scm, notifications, uriIdentity: expect.anything() }),
      SOURCE,
      'f66a2159',
      'side',
    )
  })

  it('defaults the open target and ignores non-hash text', () => {
    const { result } = setup()
    mocks.open.mockResolvedValue(undefined)

    result.current.open('f66a2159')
    result.current.open('not a hash')

    expect(mocks.open).toHaveBeenCalledTimes(1)
    expect(mocks.open).toHaveBeenCalledWith(expect.anything(), SOURCE, 'f66a2159', 'default')
  })
})
