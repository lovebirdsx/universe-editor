import {
  ICommandService,
  IFileService,
  InstantiationService,
  ServiceCollection,
  URI,
} from '@universe-editor/platform'
import { setClipboardHost } from '@universe-editor/workbench-ui'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { ServicesContext } from '../../../useService.js'
import { MarkdownLinkContextMenu } from '../MarkdownLinkContextMenu.js'
import type { MarkdownLinkContextTarget } from '../markdownLinkContext.js'

const REVEAL_COMMAND = 'workbench.files.action.revealInOsExplorer'

function makeContainer(executeCommand = vi.fn()): InstantiationService {
  const services = new ServiceCollection()
  services.set(ICommandService, { _serviceBrand: undefined, executeCommand } as never)
  services.set(IFileService, {
    _serviceBrand: undefined,
    exists: async (uri: URI) => uri.path.replaceAll('\\', '/').endsWith('/repo/target.ts'),
  } as never)
  return new InstantiationService(services)
}

function renderMenu(
  target: MarkdownLinkContextTarget,
  options: { container?: InstantiationService; linkElement?: HTMLAnchorElement } = {},
) {
  const linkElement = options.linkElement ?? document.createElement('a')
  linkElement.href = target.href
  document.body.appendChild(linkElement)
  const onClose = vi.fn()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ServicesContext.Provider value={options.container ?? makeContainer()}>
      {children}
    </ServicesContext.Provider>
  )
  render(
    <MarkdownLinkContextMenu
      x={10}
      y={20}
      linkElement={linkElement}
      target={target}
      baseUri={undefined}
      onClose={onClose}
    />,
    { wrapper },
  )
  return { linkElement, onClose }
}

beforeEach(() => {
  const write = vi.fn(async () => {})
  setClipboardHost({
    writeClipboardText: write,
    readClipboardText: async () => '',
  })
})

afterEach(() => {
  cleanup()
  setClipboardHost(undefined)
  document.body.innerHTML = ''
})

describe('MarkdownLinkContextMenu', () => {
  it('offers Open and Copy for every link, without reveal for external URLs', () => {
    renderMenu({ kind: 'external', href: 'https://example.com/x' })

    expect(screen.getByRole('menu')).toBeDefined()
    expect(screen.getByText('Open')).toBeDefined()
    expect(screen.getByText('Copy')).toBeDefined()
    expect(screen.queryByText('Open Containing Folder')).toBeNull()
  })

  it('copies the raw href', () => {
    const write = vi.fn(async () => {})
    setClipboardHost({ writeClipboardText: write, readClipboardText: async () => '' })
    renderMenu({ kind: 'external', href: 'https://example.com/x' })

    fireEvent.click(screen.getByText('Copy'))
    expect(write).toHaveBeenCalledWith('https://example.com/x')
  })

  it('routes file/symbol/anchor Open through the link activation', () => {
    const linkElement = document.createElement('a')
    const onClick = vi.fn((event: MouseEvent) => event.preventDefault())
    linkElement.addEventListener('click', onClick)
    renderMenu(
      {
        kind: 'file',
        href: 'src/a.ts',
        path: 'src/a.ts',
        line: undefined,
        col: undefined,
        endLine: undefined,
        fragment: undefined,
      },
      { linkElement },
    )

    fireEvent.click(screen.getByText('Open'))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('opens external URLs on the link owner window', () => {
    renderMenu({ kind: 'external', href: 'https://example.com/x' })
    const open = vi.spyOn(window, 'open').mockReturnValue(null)

    fireEvent.click(screen.getByText('Open'))
    expect(open).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer')
    open.mockRestore()
  })

  it('reveals a file link through the existing command', async () => {
    const executeCommand = vi.fn().mockResolvedValue(undefined)
    renderMenu(
      {
        kind: 'file',
        href: 'file:///repo/target.ts',
        path: '/repo/target.ts',
        line: undefined,
        col: undefined,
        endLine: undefined,
        fragment: undefined,
      },
      { container: makeContainer(executeCommand) },
    )

    fireEvent.click(screen.getByText('Open Containing Folder'))
    await vi.waitFor(() => expect(executeCommand).toHaveBeenCalled())
    expect(executeCommand.mock.calls[0]?.[0]).toBe(REVEAL_COMMAND)
    const uri = executeCommand.mock.calls[0]?.[1] as URI
    expect(uri.path.replaceAll('\\', '/')).toContain('/repo/target.ts')
  })
})
