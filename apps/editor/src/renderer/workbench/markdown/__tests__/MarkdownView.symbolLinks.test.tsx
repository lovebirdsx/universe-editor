/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for the opt-in symbol-link branch of MarkdownView's inline code:
 *  identifier-shaped backticks become anchors, file paths and prose stay code,
 *  and link gestures pass the right open target.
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

const { openSymbolLink } = vi.hoisted(() => ({ openSymbolLink: vi.fn() }))
vi.mock('../useMarkdownSymbolLink.js', () => ({
  useMarkdownSymbolLink: () => openSymbolLink,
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

function renderSymbol(
  text: string,
  options: { symbolLinks?: boolean; linkHandler?: MarkdownLinkHandler } = {},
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
        {...(options.symbolLinks ? { symbolLinks: true } : {})}
        {...(options.linkHandler ? { linkHandler: options.linkHandler } : {})}
      />
    </ServicesContext.Provider>,
  )
}

beforeEach(() => {
  openSymbolLink.mockReset()
})

afterEach(() => {
  cleanup()
  MermaidRenderCache.clear()
})

describe('MarkdownView symbol links', () => {
  it('renders identifier-shaped inline code as a symbol anchor when enabled', () => {
    renderSymbol('call `Foo.bar` now', { symbolLinks: true })
    const link = screen.getByTestId('md-symbol')
    expect(link.tagName).toBe('A')
    expect(link.textContent).toBe('Foo.bar')
    expect(link.getAttribute('href')).toBe('Foo.bar')
  })

  it('leaves inline code plain when symbol links are off', () => {
    const { container } = renderSymbol('call `Foo.bar` now')
    expect(screen.queryByTestId('md-symbol')).toBeNull()
    expect(container.querySelector('code')?.textContent).toBe('Foo.bar')
  })

  it('keeps prose snippets as plain code while bare file names become file links', () => {
    const { container } = renderSymbol('run `pnpm check` then open `package.json`', {
      symbolLinks: true,
    })
    expect(screen.queryByTestId('md-symbol')).toBeNull()
    expect(screen.getByTestId('md-filepath').textContent).toBe('package.json')
    expect([...container.querySelectorAll('code')].map((el) => el.textContent)).toEqual([
      'pnpm check',
    ])
  })

  it('renders whole-span bare filenames in backticks as file links', () => {
    renderSymbol('open `a.ts` then `a.ts:196`', { symbolLinks: true })
    expect([...screen.getAllByTestId('md-filepath')].map((el) => el.textContent)).toEqual([
      'a.ts',
      'a.ts:196',
    ])
    expect(screen.queryByTestId('md-symbol')).toBeNull()
  })

  it('renders slash-separated line lists as file links, not symbols', () => {
    renderSymbol(
      'see `FragmentPlaceholderPanel.tsx:389/392` and `P4ClientDataManager.ts:841/843/899`',
      { symbolLinks: true },
    )
    expect([...screen.getAllByTestId('md-filepath')].map((el) => el.textContent)).toEqual([
      'FragmentPlaceholderPanel.tsx:389/392',
      'P4ClientDataManager.ts:841/843/899',
    ])
    expect(screen.queryByTestId('md-symbol')).toBeNull()
  })

  it('renders @ref and comma line-list file paths as file links, not symbols', () => {
    renderSymbol(
      'see `Common/Misc/EngineCapabilityClient.ts:212@base` and `P4ClientDataManager.ts:841,843`',
      { symbolLinks: true },
    )
    expect([...screen.getAllByTestId('md-filepath')].map((el) => el.textContent)).toEqual([
      'Common/Misc/EngineCapabilityClient.ts:212@base',
      'P4ClientDataManager.ts:841,843',
    ])
    expect(screen.queryByTestId('md-symbol')).toBeNull()
  })

  it('renders call expressions as symbol anchors with the original text', () => {
    renderSymbol(
      "call `CapabilityUnavailableError('DataWrite.G3')` and `SurfaceProvider.handleRequest('revert')`",
      { symbolLinks: true },
    )
    expect([...screen.getAllByTestId('md-symbol')].map((el) => el.textContent)).toEqual([
      "CapabilityUnavailableError('DataWrite.G3')",
      "SurfaceProvider.handleRequest('revert')",
    ])
  })

  it('still leaves spaced prose in backticks as plain code', () => {
    const { container } = renderSymbol('open `my file.md`', { symbolLinks: true })
    expect(screen.queryByTestId('md-filepath')).toBeNull()
    expect(container.querySelector('code')?.textContent).toBe('my file.md')
  })

  it('prefers a directory file path over the symbol branch', () => {
    renderSymbol('see `src/app.ts`', { symbolLinks: true })
    expect(screen.getByTestId('md-filepath').textContent).toBe('src/app.ts')
    expect(screen.queryByTestId('md-symbol')).toBeNull()
  })

  it('does not activate inside an existing link', () => {
    const { container } = renderSymbol('[`Foo`](https://example.com)', { symbolLinks: true })
    const links = container.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]?.querySelector('code')?.textContent).toBe('Foo')
    expect(screen.queryByTestId('md-symbol')).toBeNull()
  })

  it('stays plain when the host owns link resolution', () => {
    renderSymbol('`Foo`', { symbolLinks: true, linkHandler: () => true })
    expect(screen.queryByTestId('md-symbol')).toBeNull()
  })

  it('opens with the default target on click', () => {
    renderSymbol('`Foo.bar`', { symbolLinks: true })
    screen.getByTestId('md-symbol').click()
    expect(openSymbolLink).toHaveBeenCalledWith('Foo.bar', { target: 'default' })
  })

  it('passes the original call text to the symbol opener', () => {
    renderSymbol("`SurfaceProvider.handleRequest('revert')`", { symbolLinks: true })
    screen.getByTestId('md-symbol').click()
    expect(openSymbolLink).toHaveBeenCalledWith("SurfaceProvider.handleRequest('revert')", {
      target: 'default',
    })
  })

  it('passes ctrl-click to the side group and alt-click to a new window', () => {
    renderSymbol('`Foo.bar`', { symbolLinks: true })
    const link = screen.getByTestId('md-symbol')
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
    expect(openSymbolLink).toHaveBeenLastCalledWith('Foo.bar', { target: 'side' })
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }))
    expect(openSymbolLink).toHaveBeenLastCalledWith('Foo.bar', { target: 'newWindow' })
  })

  it('activates on ctrl/cmd/alt+Enter like other preview links', () => {
    renderSymbol('`Foo.bar`', { symbolLinks: true })
    screen
      .getByTestId('md-symbol')
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    expect(openSymbolLink).toHaveBeenCalledWith('Foo.bar', { target: 'side' })
  })

  it('ignores plain Enter (the modifier is the open gesture)', () => {
    renderSymbol('`Foo.bar`', { symbolLinks: true })
    screen
      .getByTestId('md-symbol')
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(openSymbolLink).not.toHaveBeenCalled()
  })
})
