/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Symbol-reference parsing / matching / provider aggregation.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { CancellationToken, CancellationTokenSource, URI } from '@universe-editor/platform'
import type { ILanguageFeaturesService } from '../LanguageFeaturesService.js'
import type { WorkspaceSymbolEntry } from '../typescript/lspMonacoConvert.js'

vi.mock('../../../workbench/editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: { ensureInitialized: () => Promise.resolve({}) },
}))
vi.mock('../typescript/lspMonacoConvert.js', () => ({
  workspaceSymbolsToEntries: (symbols: readonly WorkspaceSymbolEntry[] | null) => symbols ?? [],
}))

const {
  _resetSymbolReferenceCacheForTests,
  entryMatchesContainer,
  entryNameMatchesFullQuery,
  isSymbolReference,
  matchSymbolEntries,
  parseSymbolReference,
  resolveSymbolReference,
  symbolQueryForProviders,
  SYMBOL_PROVIDER_TIMEOUT_MS,
} = await import('../symbolReference.js')

function entry(
  name: string,
  containerName = '',
  uri = 'file:///ws/a.ts',
  line = 1,
): WorkspaceSymbolEntry {
  return {
    name,
    containerName,
    kind: 11,
    uri: URI.parse(uri),
    range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
  } as unknown as WorkspaceSymbolEntry
}

function languageFeatures(
  providers: readonly {
    provideWorkspaceSymbols: (query: string, token: CancellationToken) => Promise<unknown>
  }[],
): ILanguageFeaturesService {
  return { getWorkspaceSymbolProviders: () => providers } as unknown as ILanguageFeaturesService
}

afterEach(() => {
  _resetSymbolReferenceCacheForTests()
  vi.useRealTimers()
})

describe('parseSymbolReference / isSymbolReference', () => {
  it.each([
    ['Foo', 'Foo', []],
    ['foo_bar', 'foo_bar', []],
    ['$value', '$value', []],
    ['Foo.bar', 'bar', ['Foo']],
    ['Foo::bar', 'bar', ['Foo']],
    ['Foo#bar', 'bar', ['Foo']],
    ['foo()', 'foo', []],
    ['Foo.bar()', 'bar', ['Foo']],
    ['Response.json()', 'json', ['Response']],
    ['foo.ts()', 'ts', ['foo']],
    ['价格计算', '价格计算', []],
  ])('parses %s', (text, name, container) => {
    expect(parseSymbolReference(text)).toEqual({ name, container, full: text.replace(/\(\)$/, '') })
    expect(isSymbolReference(text)).toBe(true)
  })

  it.each([
    '',
    'pnpm build',
    'foo-bar',
    'package.json',
    'src/foo.ts',
    'foo.ts',
    'https://example.com',
    '[label](target.md)',
    '# Heading',
    'Foo<Bar>',
    'foo(',
    'foo(a) + 1',
    'foo()()',
    'foo(a))',
    'foo (x)',
    "new Foo('x')",
    "foo('x",
    'foo.bar(x).baz',
    'a'.repeat(201),
  ])('rejects %s', (text) => {
    expect(isSymbolReference(text)).toBe(false)
    expect(parseSymbolReference(text)).toBeUndefined()
  })

  it.each([
    [
      "CapabilityUnavailableError('DataWrite.G3')",
      'CapabilityUnavailableError',
      'CapabilityUnavailableError',
      [],
    ],
    [
      "SurfaceProvider.handleRequest('revert')",
      'SurfaceProvider.handleRequest',
      'handleRequest',
      ['SurfaceProvider'],
    ],
    ["foo('x')", 'foo', 'foo', []],
    ['foo("x")', 'foo', 'foo', []],
    ['foo(`x`)', 'foo', 'foo', []],
    ["foo('a)b', 2)", 'foo', 'foo', []],
    ["foo(bar(1), 'x')", 'foo', 'foo', []],
    ["foo('it\\'s')", 'foo', 'foo', []],
    ['foo( )', 'foo', 'foo', []],
  ])('strips call arguments from %s', (text, full, name, container) => {
    expect(parseSymbolReference(text)).toEqual({ name, container, full })
    expect(isSymbolReference(text)).toBe(true)
  })

  it('caps the callee at 200 chars but allows long arguments within the total bound', () => {
    expect(isSymbolReference(`foo('${'x'.repeat(900)}')`)).toBe(true)
    expect(isSymbolReference(`foo('${'x'.repeat(1000)}')`)).toBe(false)
  })
})

describe('matchSymbolEntries', () => {
  it('matches an unqualified name and drops unrelated symbols', () => {
    const entries = [entry('foo'), entry('bar')]
    expect(matchSymbolEntries(entries, 'foo').map((e) => e.name)).toEqual(['foo'])
  })

  it('matches qualified names through the container suffix', () => {
    const entries = [
      entry('bar', 'Foo'),
      entry('bar', 'Other'),
      entry('bar', 'App.Foo'),
      entry('baz', 'Foo'),
    ]
    expect(matchSymbolEntries(entries, 'Foo.bar').map((e) => e.containerName)).toEqual([
      'Foo',
      'App.Foo',
    ])
    expect(matchSymbolEntries(entries, 'App.Foo::bar').map((e) => e.containerName)).toEqual([
      'App.Foo',
    ])
  })

  it('matches a symbol whose reported name is already qualified', () => {
    expect(matchSymbolEntries([entry('Foo.bar')], 'Foo.bar')).toHaveLength(1)
  })

  it('matches markdown heading symbols without their # prefix', () => {
    const entries = [entry('# Alpha', '', 'file:///ws/readme.md')]
    expect(matchSymbolEntries(entries, 'Alpha')).toHaveLength(1)
    expect(matchSymbolEntries(entries, 'alpha')).toHaveLength(0)
  })

  it('matches qualified refs against the server-reported direct container', () => {
    expect(
      matchSymbolEntries(
        [entry('DispatchEvent', 'UiRenderServiceAdapter')],
        'UiRenderServiceAdapter.DispatchEvent',
      ),
    ).toHaveLength(1)
  })

  it('does not fall back to the immediate container for multi-level qualifiers', () => {
    expect(matchSymbolEntries([entry('bar', 'Foo')], 'App.Foo.bar')).toHaveLength(0)
  })

  it('dedupes identical results from two providers', () => {
    const shared = entry('foo')
    expect(matchSymbolEntries([shared, { ...shared }], 'foo')).toHaveLength(1)
  })
})

describe('symbolQueryForProviders', () => {
  it.each([
    ['DispatchEvent', 'DispatchEvent', 'DispatchEvent', []],
    ['Foo.bar', 'bar', 'bar', ['Foo']],
    ['Foo::bar', 'bar', 'bar', ['Foo']],
    ['Foo#bar', 'bar', 'bar', ['Foo']],
    ['Foo.Dis', 'Dis', 'Dis', ['Foo']],
    ['Foo.bar()', 'bar', 'bar', ['Foo']],
    ['Response.json()', 'json', 'json', ['Response']],
    ['foo.ts()', 'ts', 'ts', ['foo']],
    ['  Foo.bar  ', 'bar', 'bar', ['Foo']],
  ])('splits %s into the last segment', (text, query, filterText, container) => {
    expect(symbolQueryForProviders(text)).toEqual({
      query,
      filterText,
      container,
      full: text.trim().replace(/\(\)$/, ''),
    })
  })

  it.each(['Foo.', 'Foo::', 'Foo#'])('exposes %s as an empty query with a container', (text) => {
    expect(symbolQueryForProviders(text)).toEqual({
      query: '',
      filterText: '',
      container: ['Foo'],
      full: text,
    })
  })

  it('strips call arguments from qualified queries', () => {
    expect(symbolQueryForProviders("SurfaceProvider.handleRequest('revert')")).toEqual({
      query: 'handleRequest',
      filterText: 'handleRequest',
      container: ['SurfaceProvider'],
      full: 'SurfaceProvider.handleRequest',
    })
    expect(symbolQueryForProviders("CapabilityUnavailableError('DataWrite.G3')")).toEqual({
      query: 'CapabilityUnavailableError',
      filterText: 'CapabilityUnavailableError',
      container: [],
      full: 'CapabilityUnavailableError',
    })
  })

  it.each(['', 'pnpm build', 'foo-bar', 'src/foo.ts'])(
    'keeps the raw query for non-identifier %s',
    (text) => {
      expect(symbolQueryForProviders(text)).toEqual({
        query: text,
        filterText: text,
        container: [],
        full: text,
      })
    },
  )
})

describe('entryMatchesContainer / entryNameMatchesFullQuery', () => {
  it('treats an empty container as a wildcard', () => {
    expect(entryMatchesContainer(entry('bar', ''), [])).toBe(true)
    expect(entryMatchesContainer(entry('bar', 'Foo'), [])).toBe(true)
  })

  it('matches the container suffix only', () => {
    expect(entryMatchesContainer(entry('bar', 'Foo'), ['Foo'])).toBe(true)
    expect(entryMatchesContainer(entry('bar', 'App.Foo'), ['Foo'])).toBe(true)
    expect(entryMatchesContainer(entry('bar', 'Foo'), ['App'])).toBe(false)
    expect(entryMatchesContainer(entry('bar', 'App.Foo'), ['App.Foo'])).toBe(false)
    expect(entryMatchesContainer(entry('bar', 'App.Foo'), ['App', 'Foo'])).toBe(true)
    expect(entryMatchesContainer(entry('bar', ''), ['Foo'])).toBe(false)
  })

  it('matches qualified entry names by prefix without the heading marker', () => {
    expect(entryNameMatchesFullQuery(entry('Foo.DispatchEvent'), 'Foo.Dis')).toBe(true)
    expect(
      entryNameMatchesFullQuery(entry('# Foo.DispatchEvent', '', 'file:///ws/a.md'), 'Foo.Dis'),
    ).toBe(true)
    expect(entryNameMatchesFullQuery(entry('Other.Foo.DispatchEvent'), 'Foo.Dis')).toBe(false)
    expect(entryNameMatchesFullQuery(entry('Foo.DispatchEvent'), '')).toBe(false)
  })
})

describe('resolveSymbolReference', () => {
  it('queries only the last name segment and returns exact matches', async () => {
    const calls: string[] = []
    const features = languageFeatures([
      {
        provideWorkspaceSymbols: async (query) => {
          calls.push(query)
          return [entry('bar', 'Foo'), entry('bar', 'Other')]
        },
      },
    ])
    const result = await resolveSymbolReference(features, 'Foo.bar')
    expect(calls).toEqual(['bar'])
    expect(result.map((e) => e.containerName)).toEqual(['Foo'])
  })

  it('caches a positive result for repeated lookups', async () => {
    let calls = 0
    const features = languageFeatures([
      {
        provideWorkspaceSymbols: async () => {
          calls++
          return [entry('foo')]
        },
      },
    ])
    await resolveSymbolReference(features, 'foo')
    await resolveSymbolReference(features, 'foo')
    expect(calls).toBe(1)
  })

  it('does not cache an empty result', async () => {
    let calls = 0
    const features = languageFeatures([
      {
        provideWorkspaceSymbols: async () => {
          calls++
          return []
        },
      },
    ])
    await resolveSymbolReference(features, 'missing')
    await resolveSymbolReference(features, 'missing')
    expect(calls).toBe(2)
  })

  it('degrades a throwing provider to an empty result', async () => {
    const features = languageFeatures([
      { provideWorkspaceSymbols: async () => Promise.reject(new Error('boom')) },
      { provideWorkspaceSymbols: async () => [entry('foo')] },
    ])
    await expect(resolveSymbolReference(features, 'foo')).resolves.toHaveLength(1)
  })

  it('times out a provider that never settles', async () => {
    vi.useFakeTimers()
    const features = languageFeatures([
      { provideWorkspaceSymbols: () => new Promise<never>(() => {}) },
    ])
    const pending = resolveSymbolReference(features, 'foo')
    await vi.advanceTimersByTimeAsync(SYMBOL_PROVIDER_TIMEOUT_MS)
    await expect(pending).resolves.toEqual([])
  })

  it('does not query when the parent token is already cancelled', async () => {
    let calls = 0
    const features = languageFeatures([
      {
        provideWorkspaceSymbols: async () => {
          calls++
          return [entry('foo')]
        },
      },
    ])
    const source = new CancellationTokenSource()
    source.cancel()
    await expect(resolveSymbolReference(features, 'foo', source.token)).resolves.toEqual([])
    expect(calls).toBe(0)
    source.dispose()
  })
})
