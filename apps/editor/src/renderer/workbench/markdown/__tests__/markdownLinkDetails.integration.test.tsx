import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  ColorScheme,
  IConfigurationService,
  IEditorResolverService,
  IThemeService,
  InstantiationService,
  ServiceCollection,
  type IConfigurationService as IConfigurationServiceType,
  type IEditorResolverService as IEditorResolverServiceType,
  type IThemeService as IThemeServiceType,
} from '@universe-editor/platform'
import { MarkdownView } from '../MarkdownView.js'
import { LinkDetailsHost } from '../../linkDetails/LinkDetailsHost.js'
import { ServicesContext } from '../../useService.js'

vi.mock('../../editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: {
    ensureInitialized: () => new Promise(() => {}),
  },
}))

function renderReader(text: string) {
  const services = new ServiceCollection()
  services.set(IEditorResolverService, {
    _serviceBrand: undefined,
    resolveEditors: () => [],
  } as unknown as IEditorResolverServiceType)
  services.set(IConfigurationService, {
    _serviceBrand: undefined,
    get: () => undefined,
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
  } as unknown as IConfigurationServiceType)
  services.set(IThemeService, {
    _serviceBrand: undefined,
    getColorTheme: () => ({ type: ColorScheme.DARK }),
    onDidColorThemeChange: () => ({ dispose: () => {} }),
  } as unknown as IThemeServiceType)
  const inst = new InstantiationService(services)
  return render(
    <ServicesContext.Provider value={inst}>
      <MarkdownView text={text} />
      <LinkDetailsHost />
    </ServicesContext.Provider>,
  )
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('MarkdownView link details integration', () => {
  it('opens a card for a rendered link and lets the pointer enter it', () => {
    vi.useFakeTimers()
    renderReader('[site](https://example.com) and [install](#install)\n\n## Install\n')
    const link = screen.getByRole('link', { name: 'site' })

    fireEvent.pointerMove(link, { clientX: 10, clientY: 10 })
    act(() => vi.advanceTimersByTime(350))
    const card = screen.getByRole('tooltip')
    expect(card.textContent).toContain('example.com')

    fireEvent.mouseOut(link, { relatedTarget: card })
    fireEvent.mouseEnter(card)
    act(() => vi.advanceTimersByTime(500))
    expect(screen.getByRole('tooltip')).toBe(card)

    fireEvent.mouseLeave(card)
    act(() => vi.advanceTimersByTime(250))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('describes a heading link with its target text and closes before a click', () => {
    vi.useFakeTimers()
    renderReader('[install](#install)\n\n## Install\n\nBody')
    const link = screen.getByRole('link', { name: 'install' })

    fireEvent.pointerMove(link, { clientX: 10, clientY: 10 })
    act(() => vi.advanceTimersByTime(350))
    const card = screen.getByRole('tooltip')
    expect(card.textContent).toContain('Install')

    fireEvent.mouseDown(link)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})
