/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for useMarkdownSymbolLink — the preview gesture that resolves a
 *  backticked symbol through every workspace symbol provider and either jumps,
 *  opens the picker prefilled, or warns.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import {
  IEditorGroupsService,
  INotificationService,
  IUriIdentityService,
  InstantiationService,
  ServiceCollection,
  Severity,
} from '@universe-editor/platform'
import { ILanguageFeaturesService } from '../../../services/languageFeatures/LanguageFeaturesService.js'
import { IQuickAccessController } from '../../../services/quickInput/QuickAccessController.js'
import { IWindowFocusService } from '../../../services/windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../../../services/windows/auxiliaryEditorWindowService.js'
import { ServicesContext } from '../../useService.js'
import { useMarkdownSymbolLink } from '../useMarkdownSymbolLink.js'

const mocks = vi.hoisted(() => ({
  resolveSymbolReference: vi.fn(),
  parseSymbolReference: vi.fn(),
  openSymbolLocation: vi.fn(),
}))

vi.mock('../../../services/languageFeatures/symbolReference.js', () => ({
  resolveSymbolReference: mocks.resolveSymbolReference,
  parseSymbolReference: mocks.parseSymbolReference,
  symbolEntryLocation: (entry: {
    uri: unknown
    range: { startLineNumber: number; startColumn: number }
  }) => ({
    uri: entry.uri,
    lineNumber: entry.range.startLineNumber,
    column: entry.range.startColumn,
  }),
}))

vi.mock('../../../services/editor/openSymbolLocation.js', () => ({
  openSymbolLocation: mocks.openSymbolLocation,
}))

function entry(uri: string, lineNumber: number, column: number) {
  return { uri, range: { startLineNumber: lineNumber, startColumn: column } }
}

function mount(options: { languageFeatures?: boolean } = {}) {
  const notify = vi.fn()
  const show = vi.fn()
  const services = new ServiceCollection()
  if (options.languageFeatures !== false) {
    services.set(ILanguageFeaturesService, {
      _serviceBrand: undefined,
      getWorkspaceSymbolProviders: () => [],
    } as never)
  }
  services.set(IEditorGroupsService, { _serviceBrand: undefined } as never)
  services.set(IUriIdentityService, { _serviceBrand: undefined } as never)
  services.set(IWindowFocusService, { _serviceBrand: undefined } as never)
  services.set(IAuxiliaryEditorWindowService, { _serviceBrand: undefined } as never)
  services.set(IQuickAccessController, { _serviceBrand: undefined, show } as never)
  services.set(INotificationService, { _serviceBrand: undefined, notify } as never)
  const instantiation = new InstantiationService(services)
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ServicesContext.Provider value={instantiation}>{children}</ServicesContext.Provider>
  )
  const { result } = renderHook(() => useMarkdownSymbolLink(), { wrapper })
  return {
    click: (text: string, opts?: { target?: 'default' | 'side' | 'newWindow' }) =>
      result.current(text, opts),
    notify,
    show,
  }
}

beforeEach(() => {
  mocks.resolveSymbolReference.mockReset()
  mocks.parseSymbolReference.mockReset()
  mocks.openSymbolLocation.mockReset()
  mocks.openSymbolLocation.mockResolvedValue(undefined)
  mocks.parseSymbolReference.mockImplementation((text: string) => {
    const full = text.replace(/\(\)$/, '')
    const parts = full.split(/\.|::|#/)
    const name = parts.pop() ?? full
    return { name, container: parts, full }
  })
})

afterEach(() => {
  cleanup()
})

describe('useMarkdownSymbolLink', () => {
  it('jumps straight to the only exact match', async () => {
    mocks.resolveSymbolReference.mockResolvedValue([entry('file:///ws/defs.ts', 3, 5)])
    const { click, notify, show } = mount()

    click('TargetSymbol')

    await waitFor(() => expect(mocks.openSymbolLocation).toHaveBeenCalledTimes(1))
    const [services, location, target] = mocks.openSymbolLocation.mock.calls[0]!
    expect(Object.keys(services).sort()).toEqual([
      'auxWindows',
      'groups',
      'instantiation',
      'uriIdentity',
      'windowFocus',
    ])
    expect(location).toEqual({ uri: 'file:///ws/defs.ts', lineNumber: 3, column: 5 })
    expect(target).toBe('default')
    expect(show).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('passes the click target through to the open', async () => {
    mocks.resolveSymbolReference.mockResolvedValue([entry('file:///ws/defs.ts', 3, 5)])
    const { click } = mount()

    click('TargetSymbol', { target: 'side' })

    await waitFor(() => expect(mocks.openSymbolLocation).toHaveBeenCalledTimes(1))
    expect(mocks.openSymbolLocation.mock.calls[0]?.[2]).toBe('side')
  })

  it('opens the symbol picker prefilled with the full qualified name for several matches', async () => {
    mocks.resolveSymbolReference.mockResolvedValue([
      entry('file:///ws/a.ts', 1, 1),
      entry('file:///ws/b.ts', 2, 1),
    ])
    const { click, notify, show } = mount()

    click('Foo.bar')

    await waitFor(() => expect(show).toHaveBeenCalledWith('#Foo.bar'))
    expect(mocks.openSymbolLocation).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('drops the call suffix from the prefilled qualified name', async () => {
    mocks.resolveSymbolReference.mockResolvedValue([
      entry('file:///ws/a.ts', 1, 1),
      entry('file:///ws/b.ts', 2, 1),
    ])
    const { click, show } = mount()

    click('Foo.bar()')

    await waitFor(() => expect(show).toHaveBeenCalledWith('#Foo.bar'))
  })

  it('prefills the stripped qualified name for a call with arguments', async () => {
    mocks.resolveSymbolReference.mockResolvedValue([
      entry('file:///ws/a.ts', 1, 1),
      entry('file:///ws/b.ts', 2, 1),
    ])
    mocks.parseSymbolReference.mockReturnValue({
      name: 'handleRequest',
      container: ['SurfaceProvider'],
      full: 'SurfaceProvider.handleRequest',
    })
    const { click, show } = mount()

    click("SurfaceProvider.handleRequest('revert')")

    await waitFor(() => expect(show).toHaveBeenCalledWith('#SurfaceProvider.handleRequest'))
  })

  it('warns when no provider knows the symbol', async () => {
    mocks.resolveSymbolReference.mockResolvedValue([])
    const { click, notify, show } = mount()

    click('Missing.symbol')

    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1))
    expect(notify.mock.calls[0]?.[0]).toMatchObject({ severity: Severity.Warning })
    expect(notify.mock.calls[0]?.[0]?.message).toContain('No symbol found: Missing.symbol')
    expect(show).not.toHaveBeenCalled()
  })

  it('stays silent when the language-features service is not bound', () => {
    const { click, notify, show } = mount({ languageFeatures: false })

    click('TargetSymbol')

    expect(mocks.resolveSymbolReference).not.toHaveBeenCalled()
    expect(mocks.openSymbolLocation).not.toHaveBeenCalled()
    expect(show).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('swallows a failed resolution without notifying', async () => {
    mocks.resolveSymbolReference.mockRejectedValue(new Error('provider exploded'))
    const { click, notify } = mount()

    click('TargetSymbol')

    await waitFor(() => expect(mocks.resolveSymbolReference).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(notify).not.toHaveBeenCalled()
    expect(mocks.openSymbolLocation).not.toHaveBeenCalled()
  })
})
