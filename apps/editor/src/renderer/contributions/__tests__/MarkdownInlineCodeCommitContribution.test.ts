/*---------------------------------------------------------------------------------------------
 *  Tests for MarkdownInlineCodeCommitContribution (and the symbol provider's
 *  hash skip): a backticked short hash resolves to the synthetic Git Graph
 *  target URI, while non-hash spans never reach the commit resolver.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '@universe-editor/platform'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MarkdownInlineCodeCommitContribution } from '../MarkdownInlineCodeCommitContribution.js'
import { MarkdownInlineCodeSymbolContribution } from '../MarkdownInlineCodeSymbolContribution.js'
import { gitGraphCommitTargetUri } from '../../services/gitGraph/commitHashReference.js'

const HASH = 'f66a215921234567890abcdef1234567890abcde'

const monacoMock = vi.hoisted(() => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('../../workbench/editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: { ensureInitialized: monacoMock.ensureInitialized },
}))

const resolveCommitMock = vi.hoisted(() => vi.fn())
vi.mock('../../services/gitGraph/resolveCommitReference.js', () => ({
  resolveCommitReference: resolveCommitMock,
}))

const symbolMocks = vi.hoisted(() => ({
  isSymbolReference: vi.fn(),
  resolveSymbolReference: vi.fn(),
}))
vi.mock('../../services/languageFeatures/symbolReference.js', () => ({
  isSymbolReference: symbolMocks.isSymbolReference,
  resolveSymbolReference: symbolMocks.resolveSymbolReference,
}))

function fakeMonaco() {
  return {
    Uri: { parse: (value: string) => ({ toString: () => value }) },
  }
}

function setup() {
  const providers: Array<{
    provideDefinition: (
      model: { isDisposed(): boolean; getValue(): string; uri: { toString(): string } },
      position: { lineNumber: number; column: number },
    ) => Promise<unknown>
  }> = []
  const languageFeatures = {
    registerDefinitionProvider: (_language: string, provider: (typeof providers)[number]) => {
      providers.push(provider)
      return { dispose() {} }
    },
  }
  const commands = { executeCommand: vi.fn() }
  const scm = { sourceControls: { get: () => [] } }
  const uriIdentity = {
    relativePathUnder: () => null,
    getPathComparisonKey: (value: string) => value,
  }
  return { providers, languageFeatures, commands, scm, uriIdentity }
}

function makeModel(text: string) {
  return { isDisposed: () => false, getValue: () => text, uri: URI.file('/repo/docs/a.md') }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  resolveCommitMock.mockReset()
  symbolMocks.isSymbolReference.mockReset()
  symbolMocks.resolveSymbolReference.mockReset()
  monacoMock.ensureInitialized.mockResolvedValue(fakeMonaco())
})

describe('MarkdownInlineCodeCommitContribution', () => {
  it('resolves a backticked short hash to a Git Graph target location', async () => {
    const { providers, languageFeatures, commands, scm, uriIdentity } = setup()
    resolveCommitMock.mockResolvedValue({ status: 'ok', hash: HASH })
    new MarkdownInlineCodeCommitContribution(
      languageFeatures as never,
      commands as never,
      scm as never,
      uriIdentity as never,
    )
    await flush()

    const model = makeModel('see `f66a21592` now')
    const result = (await providers[0]!.provideDefinition(model, {
      lineNumber: 1,
      column: 8,
    })) as Array<{ uri: { toString(): string }; range: Record<string, number> }>

    expect(resolveCommitMock).toHaveBeenCalledWith(
      expect.objectContaining({ commands, scm, uriIdentity }),
      URI.file('/repo/docs/a.md'),
      'f66a21592',
    )
    expect(result).toHaveLength(1)
    expect(result[0]?.uri.toString()).toBe(gitGraphCommitTargetUri(HASH).toString())
    expect(result[0]?.range).toEqual({
      startLineNumber: 1,
      startColumn: 6,
      endLineNumber: 1,
      endColumn: 15,
    })
  })

  it('returns null for non-hash spans and failed resolutions', async () => {
    const { providers, languageFeatures, commands, scm, uriIdentity } = setup()
    new MarkdownInlineCodeCommitContribution(
      languageFeatures as never,
      commands as never,
      scm as never,
      uriIdentity as never,
    )
    await flush()

    expect(
      await providers[0]!.provideDefinition(makeModel('call `Foo.bar`'), {
        lineNumber: 1,
        column: 9,
      }),
    ).toBeNull()
    expect(resolveCommitMock).not.toHaveBeenCalled()

    resolveCommitMock.mockResolvedValue({ status: 'missing' })
    expect(
      await providers[0]!.provideDefinition(makeModel('see `f66a21592`'), {
        lineNumber: 1,
        column: 8,
      }),
    ).toBeNull()
  })
})

describe('MarkdownInlineCodeSymbolContribution hash handling', () => {
  it('skips commit-shaped spans before looking up symbols', async () => {
    const { providers, languageFeatures } = setup()
    symbolMocks.isSymbolReference.mockReturnValue(true)
    new MarkdownInlineCodeSymbolContribution(languageFeatures as never)
    await flush()

    const result = await providers[0]!.provideDefinition(makeModel('see `f66a21592`'), {
      lineNumber: 1,
      column: 8,
    })

    expect(result).toBeNull()
    expect(symbolMocks.isSymbolReference).not.toHaveBeenCalled()
    expect(symbolMocks.resolveSymbolReference).not.toHaveBeenCalled()
  })
})
