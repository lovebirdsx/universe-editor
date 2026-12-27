/*---------------------------------------------------------------------------------------------
 *  Tests for the opt-in commit-link branch of MarkdownView's inline code:
 *  hash-shaped backticks become anchors, commit wins over symbol links, and
 *  link gestures pass the right open target.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import {
  IConfigurationService,
  IEditorResolverService,
  IThemeService,
  ColorScheme,
  InstantiationService,
  ServiceCollection,
} from '@universe-editor/platform'
import type {
  IConfigurationService as IConfigurationServiceType,
  IEditorResolverService as IEditorResolverServiceType,
  IThemeService as IThemeServiceType,
} from '@universe-editor/platform'
import { MarkdownView } from '../MarkdownView.js'
import type { MarkdownLinkHandler } from '../MarkdownView.js'
import { MermaidRenderCache } from '../mermaidRenderCache.js'
import { ServicesContext } from '../../useService.js'

// Monaco won't load under happy-dom; keep CodeBlock on its plain-text fallback.
vi.mock('../../editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: {
    ensureInitialized: () => new Promise(() => {}),
  },
}))

vi.mock('@universe-editor/mermaid-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@universe-editor/mermaid-runtime')>()
  return {
    ...actual,
    MermaidLoader: {
      ensureInitialized: () => Promise.resolve({}),
      render: vi.fn(),
    },
  }
})

const commitApi = vi.hoisted(() => ({
  open: vi.fn(),
  resolve: vi.fn(),
}))
vi.mock('../useMarkdownCommitLink.js', () => ({
  useMarkdownCommitLink: () => commitApi,
}))

function makeResolver(): IEditorResolverServiceType {
  return {
    _serviceBrand: undefined,
    registerEditor: () => ({ dispose: () => {} }),
    resolveEditors: () => [],
    openEditor: vi.fn().mockResolvedValue(undefined),
  } as unknown as IEditorResolverServiceType
}

function makeConfig(): IConfigurationServiceType {
  return {
    _serviceBrand: undefined,
    get: () => 'dark',
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
  } as unknown as IConfigurationServiceType
}

function makeThemeService(): IThemeServiceType {
  return {
    _serviceBrand: undefined,
    getColorTheme: () => ({ type: ColorScheme.DARK }),
    onDidColorThemeChange: () => ({ dispose: () => {} }),
  } as unknown as IThemeServiceType
}

function renderView(
  text: string,
  options: {
    commitLinks?: boolean
    symbolLinks?: boolean
    linkHandler?: MarkdownLinkHandler
  } = {},
) {
  const services = new ServiceCollection()
  services.set(IEditorResolverService, makeResolver())
  services.set(IConfigurationService, makeConfig())
  services.set(IThemeService, makeThemeService())
  const inst = new InstantiationService(services)
  return render(
    <ServicesContext.Provider value={inst}>
      <MarkdownView
        text={text}
        {...(options.commitLinks ? { commitLinks: true } : {})}
        {...(options.symbolLinks ? { symbolLinks: true } : {})}
        {...(options.linkHandler ? { linkHandler: options.linkHandler } : {})}
      />
    </ServicesContext.Provider>,
  )
}

beforeEach(() => {
  commitApi.open.mockReset()
  commitApi.resolve.mockReset()
})

afterEach(() => {
  cleanup()
  MermaidRenderCache.clear()
})

describe('MarkdownView commit links', () => {
  it('renders hash-shaped inline code as a commit anchor when enabled', () => {
    renderView('see `f66a21592` now', { commitLinks: true })
    const link = screen.getByTestId('md-commit')
    expect(link.tagName).toBe('A')
    expect(link.textContent).toBe('f66a21592')
    expect(link.getAttribute('href')).toBe('f66a21592')
  })

  it('leaves commit-shaped inline code plain when commit links are off', () => {
    const { container } = renderView('see `f66a21592` now')
    expect(screen.queryByTestId('md-commit')).toBeNull()
    expect(container.querySelector('code')?.textContent).toBe('f66a21592')
  })

  it('prefers the commit branch over symbol links for hex spans', () => {
    renderView('`f66a21592`', { commitLinks: true, symbolLinks: true })
    expect(screen.getByTestId('md-commit')).toBeTruthy()
    expect(screen.queryByTestId('md-symbol')).toBeNull()
  })

  it('keeps symbol links working for non-hash identifiers', () => {
    renderView('`Foo.bar`', { commitLinks: true, symbolLinks: true })
    expect(screen.getByTestId('md-symbol')).toBeTruthy()
    expect(screen.queryByTestId('md-commit')).toBeNull()
  })

  it('does not activate inside an existing link', () => {
    const { container } = renderView('[`f66a21592`](https://example.com)', { commitLinks: true })
    const links = container.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]?.querySelector('code')?.textContent).toBe('f66a21592')
    expect(screen.queryByTestId('md-commit')).toBeNull()
  })

  it('stays plain when the host owns link resolution', () => {
    renderView('`f66a21592`', { commitLinks: true, linkHandler: () => true })
    expect(screen.queryByTestId('md-commit')).toBeNull()
  })

  it('opens with the default target on click', () => {
    renderView('`f66a21592`', { commitLinks: true })
    screen.getByTestId('md-commit').click()
    expect(commitApi.open).toHaveBeenCalledWith('f66a21592', { target: 'default' })
  })

  it('passes ctrl-click to the side group and alt-click to a new window', () => {
    renderView('`f66a21592`', { commitLinks: true })
    const link = screen.getByTestId('md-commit')
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
    expect(commitApi.open).toHaveBeenLastCalledWith('f66a21592', { target: 'side' })
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }))
    expect(commitApi.open).toHaveBeenLastCalledWith('f66a21592', { target: 'newWindow' })
  })

  it('activates on ctrl/cmd/alt+Enter and ignores plain Enter', () => {
    renderView('`f66a21592`', { commitLinks: true })
    const link = screen.getByTestId('md-commit')
    link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(commitApi.open).not.toHaveBeenCalled()
    link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    expect(commitApi.open).toHaveBeenCalledWith('f66a21592', { target: 'side' })
  })
})
