/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/services/languageFeatures/LanguageFeaturesService.ts
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { DisposableTracker, setDisposableTracker } from '@universe-editor/platform'

const registerDocumentSymbolProvider = vi.fn(() => ({ dispose: vi.fn() }))
const registerDefinitionProvider = vi.fn(() => ({ dispose: vi.fn() }))
const registerReferenceProvider = vi.fn(() => ({ dispose: vi.fn() }))
const registerRenameProvider = vi.fn(() => ({ dispose: vi.fn() }))
const registerDocumentFormattingEditProvider = vi.fn(() => ({ dispose: vi.fn() }))
const registerDocumentRangeFormattingEditProvider = vi.fn(() => ({ dispose: vi.fn() }))

vi.mock('../../../workbench/editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: {
    get: () => ({
      languages: {
        registerDocumentSymbolProvider,
        registerDefinitionProvider,
        registerReferenceProvider,
        registerRenameProvider,
        registerDocumentFormattingEditProvider,
        registerDocumentRangeFormattingEditProvider,
      },
    }),
  },
}))

import { LanguageFeaturesService } from '../LanguageFeaturesService.js'

const fakeProvider = { provideDocumentSymbols: vi.fn() } as never

describe('LanguageFeaturesService', () => {
  it('exposes a registered document symbol provider via the mirror table', () => {
    const svc = new LanguageFeaturesService()
    svc.registerDocumentSymbolProvider('markdown', fakeProvider)
    expect(svc.getDocumentSymbolProviders('markdown')).toHaveLength(1)
    expect(svc.getDocumentSymbolProviders('json')).toEqual([])
    svc.dispose()
  })

  it('forwards the registration to Monaco', () => {
    registerDocumentSymbolProvider.mockClear()
    const svc = new LanguageFeaturesService()
    svc.registerDocumentSymbolProvider('markdown', fakeProvider)
    expect(registerDocumentSymbolProvider).toHaveBeenCalledTimes(1)
    expect(registerDocumentSymbolProvider).toHaveBeenCalledWith('markdown', fakeProvider)
    svc.dispose()
  })

  it('fires onDidChangeDocumentSymbolProviders on register and dispose', () => {
    const svc = new LanguageFeaturesService()
    const seen: string[] = []
    svc.onDidChangeDocumentSymbolProviders((e) => seen.push(e.languageId))
    const reg = svc.registerDocumentSymbolProvider('markdown', fakeProvider)
    reg.dispose()
    expect(seen).toEqual(['markdown', 'markdown'])
    svc.dispose()
  })

  it('removes the provider and the Monaco registration on dispose', () => {
    const monacoDispose = vi.fn()
    registerDocumentSymbolProvider.mockReturnValueOnce({ dispose: monacoDispose })
    const svc = new LanguageFeaturesService()
    const reg = svc.registerDocumentSymbolProvider('markdown', fakeProvider)
    expect(svc.getDocumentSymbolProviders('markdown')).toHaveLength(1)
    reg.dispose()
    expect(monacoDispose).toHaveBeenCalledTimes(1)
    expect(svc.getDocumentSymbolProviders('markdown')).toEqual([])
    svc.dispose()
  })

  it('also forwards definition and reference providers to Monaco', () => {
    registerDefinitionProvider.mockClear()
    registerReferenceProvider.mockClear()
    const svc = new LanguageFeaturesService()
    svc.registerDefinitionProvider('markdown', fakeProvider)
    svc.registerReferenceProvider('markdown', fakeProvider)
    expect(registerDefinitionProvider).toHaveBeenCalledTimes(1)
    expect(registerReferenceProvider).toHaveBeenCalledTimes(1)
    svc.dispose()
  })

  it('mirrors rename and formatting providers and reports them via has* queries', () => {
    registerRenameProvider.mockClear()
    registerDocumentFormattingEditProvider.mockClear()
    registerDocumentRangeFormattingEditProvider.mockClear()
    const svc = new LanguageFeaturesService()
    const symbolEvents = vi.fn()
    svc.onDidChangeDocumentSymbolProviders(symbolEvents)
    const providerEvents = vi.fn()
    svc.onDidChangeProviders(providerEvents)
    expect(svc.hasRenameProvider('typescript')).toBe(false)
    expect(svc.hasDocumentFormattingProvider('typescript')).toBe(false)
    expect(svc.hasDocumentRangeFormattingProvider('typescript')).toBe(false)

    const rename = svc.registerRenameProvider('typescript', fakeProvider)
    const docFormat = svc.registerDocumentFormattingEditProvider('typescript', fakeProvider)
    const rangeFormat = svc.registerDocumentRangeFormattingEditProvider('typescript', fakeProvider)
    expect(registerRenameProvider).toHaveBeenCalledWith('typescript', fakeProvider)
    expect(registerDocumentFormattingEditProvider).toHaveBeenCalledWith('typescript', fakeProvider)
    expect(registerDocumentRangeFormattingEditProvider).toHaveBeenCalledWith(
      'typescript',
      fakeProvider,
    )
    expect(svc.hasRenameProvider('typescript')).toBe(true)
    expect(svc.hasDocumentFormattingProvider('typescript')).toBe(true)
    expect(svc.hasDocumentRangeFormattingProvider('typescript')).toBe(true)
    expect(svc.hasRenameProvider('plaintext')).toBe(false)
    expect(symbolEvents).not.toHaveBeenCalled()
    expect(providerEvents).toHaveBeenCalledTimes(3)

    rename.dispose()
    docFormat.dispose()
    rangeFormat.dispose()
    expect(svc.hasRenameProvider('typescript')).toBe(false)
    expect(svc.hasDocumentFormattingProvider('typescript')).toBe(false)
    expect(svc.hasDocumentRangeFormattingProvider('typescript')).toBe(false)
    expect(symbolEvents).not.toHaveBeenCalled()
    expect(providerEvents).toHaveBeenCalledTimes(6)
    svc.dispose()
  })

  describe('language server status', () => {
    it('treats an unreported server as ready', () => {
      const svc = new LanguageFeaturesService()
      expect(svc.getLanguageServerStatus('typescript')).toBe('ready')
      expect(svc.hasStartingLanguageServer()).toBe(false)
      svc.dispose()
    })

    it('tracks status and fires on change', () => {
      const svc = new LanguageFeaturesService()
      const seen: Array<{ id: string; status: string }> = []
      svc.onDidChangeLanguageServerStatus((e) => seen.push(e))
      svc.setLanguageServerStatus('typescript', 'starting')
      svc.setLanguageServerStatus('typescript', 'starting') // dedup, no event
      svc.setLanguageServerStatus('typescript', 'ready')
      expect(seen).toEqual([
        { id: 'typescript', status: 'starting' },
        { id: 'typescript', status: 'ready' },
      ])
      svc.dispose()
    })

    it('whenLanguageServersSettled resolves immediately when none is starting', async () => {
      const svc = new LanguageFeaturesService()
      svc.setLanguageServerStatus('typescript', 'ready')
      await expect(svc.whenLanguageServersSettled()).resolves.toBeUndefined()
      svc.dispose()
    })

    it('whenLanguageServersSettled waits for a starting server to settle', async () => {
      const svc = new LanguageFeaturesService()
      svc.setLanguageServerStatus('typescript', 'starting')
      let resolved = false
      const p = svc.whenLanguageServersSettled().then(() => {
        resolved = true
      })
      expect(resolved).toBe(false)
      svc.setLanguageServerStatus('typescript', 'ready')
      await p
      expect(resolved).toBe(true)
      svc.dispose()
    })

    it('does not leak the settle listener when disposed while a server is still starting', () => {
      const tracker = new DisposableTracker()
      setDisposableTracker(tracker)
      try {
        const svc = new LanguageFeaturesService()
        svc.setLanguageServerStatus('typescript', 'starting')
        // Never settles: the returned promise stays pending forever, matching an
        // e2e teardown where the language server is still cold-starting.
        void svc.whenLanguageServersSettled()
        svc.dispose()
        expect(tracker.computeLeakingDisposables()).toBeUndefined()
      } finally {
        setDisposableTracker(null)
      }
    })
  })
})
