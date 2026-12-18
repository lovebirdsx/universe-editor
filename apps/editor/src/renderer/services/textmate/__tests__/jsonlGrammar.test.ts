/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Integration pin for the JSON Lines grammar + its language configuration:
 *  loads the real files through vscode-textmate + oniguruma and asserts each
 *  line of a multi-line JSONL document scopes independently with the
 *  `source.json.lines` scopes the theme colors, and that the declaration keeps
 *  auto-closing pairs without introducing comment syntax.
 *--------------------------------------------------------------------------------------------*/

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { INITIAL, type IGrammar, type IOnigLib, type StateStack } from 'vscode-textmate'
import { beforeAll, describe, expect, it } from 'vitest'
import { URI } from '@universe-editor/platform'
import { parseLanguageConfiguration } from '../../languages/languageConfiguration.js'
import { GrammarRegistry, type IGrammarDefinition } from '../grammarRegistry.js'
import { TMGrammarFactory } from '../tmGrammarFactory.js'

const require = createRequire(import.meta.url)
const repoRoot = join(fileURLToPath(import.meta.url), '../../../../../../../..')
const JSONL_GRAMMAR_PATH = join(
  repoRoot,
  'extensions/textmate-grammars/syntaxes/JSONL.tmLanguage.json',
)
const LANGUAGE_CONFIG_PATH = join(
  repoRoot,
  'extensions/textmate-grammars/language-configuration.json',
)

let onigLib: IOnigLib

beforeAll(async () => {
  const oniguruma = require('vscode-oniguruma') as typeof import('vscode-oniguruma')
  const wasmPath = require.resolve('vscode-oniguruma/release/onig.wasm')
  await oniguruma.loadWASM({ data: readFileSync(wasmPath) })
  onigLib = {
    createOnigScanner: (sources: string[]) => oniguruma.createOnigScanner(sources),
    createOnigString: (str: string) => oniguruma.createOnigString(str),
  }
})

function jsonlDefinition(): IGrammarDefinition {
  return {
    language: 'jsonl',
    scopeName: 'source.json.lines',
    path: './syntaxes/JSONL.tmLanguage.json',
    location: URI.file(JSONL_GRAMMAR_PATH),
    sourceExtensionId: 'test',
  }
}

async function loadGrammar(): Promise<IGrammar> {
  const grammars = new GrammarRegistry()
  grammars.registerGrammars([jsonlDefinition()])
  const factory = new TMGrammarFactory(
    { readFile: (location) => Promise.resolve(readFileSync(location.fsPath, 'utf8')) },
    grammars,
    Promise.resolve(onigLib),
    () => 42,
  )
  const { grammar } = await factory.createGrammar(jsonlDefinition(), 'jsonl')
  factory.dispose()
  return grammar
}

/** Tokenize a whole document, returning each line's tokens with scope stacks. */
function tokenize(grammar: IGrammar, text: string): string[][][] {
  let state: StateStack | null = INITIAL
  return text.split('\n').map((line) => {
    const result = grammar.tokenizeLine(line, state, 500)
    state = result.ruleStack
    return result.tokens.map((t) => t.scopes)
  })
}

function lineHasScope(lines: string[][][], lineIndex: number, scope: string): boolean {
  return lines[lineIndex]!.some((scopes) => scopes.includes(scope))
}

describe('JSON Lines grammar (real textmate + oniguruma)', () => {
  it('scopes every line of a JSONL document independently', async () => {
    const grammar = await loadGrammar()
    const lines = tokenize(
      grammar,
      ['{"name":"universe","count":42}', '{"ok":true,"items":[1,2]}'].join('\n'),
    )
    expect(lineHasScope(lines, 0, 'support.type.property-name.json.lines')).toBe(true)
    expect(lineHasScope(lines, 0, 'string.quoted.double.json.lines')).toBe(true)
    expect(lineHasScope(lines, 0, 'constant.numeric.json.lines')).toBe(true)
    expect(lineHasScope(lines, 1, 'support.type.property-name.json.lines')).toBe(true)
    expect(lineHasScope(lines, 1, 'constant.language.json.lines')).toBe(true)
    expect(lineHasScope(lines, 1, 'punctuation.definition.array.begin.json.lines')).toBe(true)
  })
})

describe('JSON Lines language configuration', () => {
  it('declares brackets and auto-closing pairs without comment syntax', () => {
    const config = parseLanguageConfiguration(readFileSync(LANGUAGE_CONFIG_PATH, 'utf8'))
    expect(config).toBeDefined()
    expect(config!.brackets).toEqual([
      ['{', '}'],
      ['[', ']'],
    ])
    expect(config!.autoClosingPairs).toEqual([
      { open: '{', close: '}', notIn: ['string'] },
      { open: '[', close: ']', notIn: ['string'] },
      { open: '"', close: '"', notIn: ['string'] },
    ])
    expect(config!.surroundingPairs).toEqual([
      { open: '{', close: '}' },
      { open: '[', close: ']' },
      { open: '"', close: '"' },
    ])
    expect(config!.comments).toBeUndefined()
  })
})
