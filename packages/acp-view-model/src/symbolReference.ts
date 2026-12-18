/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Inline-code symbol reference parsing shared by the editor renderer, the Mermaid
 *  source preprocessor and the phone PWA.
 *--------------------------------------------------------------------------------------------*/

import { looksLikeFilePath } from './filePathLink.js'

/** Long enough for deeply qualified names, short enough to skip prose. */
const MAX_REFERENCE_LENGTH = 200
/** Total inline-code cap including call arguments, to keep the scan bounded. */
const MAX_REFERENCE_TEXT_LENGTH = 1000
const SEPARATOR = /\.|::|#/
const PLAIN_REFERENCE =
  /^[\p{ID_Start}_$][\p{ID_Continue}$]*(?:(?:\.|::|#)[\p{ID_Start}_$][\p{ID_Continue}$]*)*$/u
const IDENTIFIER_SEGMENT = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u

export interface SymbolReferenceParts {
  /** Last name segment, the part workspace providers are queried with. */
  readonly name: string
  /** Qualifier segments before the name (`Foo.Bar.baz` → `['Foo','Bar']`). */
  readonly container: readonly string[]
  /** Full reference without the call suffix (`Foo.Bar.baz()` → `Foo.Bar.baz`). */
  readonly full: string
}

/**
 * Strip a trailing call's argument list (`Foo.bar()` / `Foo('x', 1) → Foo`).
 * Brackets inside quoted strings do not count, and the call must close at the
 * very end of the span so trailing expressions or chained calls stay plain.
 */
function stripTrailingCall(text: string): string | undefined {
  const open = text.indexOf('(')
  if (open === -1) return text
  let depth = 0
  let quote: string | undefined
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (quote !== undefined) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth++
      continue
    }
    if (ch === ')') {
      depth--
      if (depth === 0) return i === text.length - 1 ? text.slice(0, open) : undefined
    }
  }
  return undefined
}

/**
 * Split a backticked identifier into its name/qualifier parts. Trailing call
 * arguments (`Foo.bar()`, `Foo('x')`) are stripped first. Returns undefined
 * for anything that is not identifier-shaped — including bare file names like
 * `package.json`, which `looksLikeFilePath` already classifies.
 */
export function parseSymbolReference(text: string): SymbolReferenceParts | undefined {
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_REFERENCE_TEXT_LENGTH) return undefined
  const callee = stripTrailingCall(trimmed)
  if (callee === undefined || callee.length === 0 || callee.length > MAX_REFERENCE_LENGTH) {
    return undefined
  }
  if (looksLikeFilePath(trimmed)) return undefined
  if (!PLAIN_REFERENCE.test(callee)) return undefined
  const parts = callee.split(SEPARATOR)
  const name = parts.pop()
  if (name === undefined) return undefined
  return { name, container: parts, full: callee }
}

export function isSymbolReference(text: string): boolean {
  return parseSymbolReference(text) !== undefined
}

/** Split a live picker query into the provider query and qualifier filter. */
export interface ProviderSymbolQuery {
  /** Last name segment; empty means "do not query" (e.g. trailing `Foo.`). */
  readonly query: string
  /** Last segment, used for fuzzy scoring / highlight spans. */
  readonly filterText: string
  /** Qualifier segments the entry must end with; empty for unqualified names. */
  readonly container: readonly string[]
  /** Full query without the trailing call suffix. */
  readonly full: string
}

/**
 * Split a live workspace-symbol query. Unlike {@link parseSymbolReference} this
 * tolerates a trailing separator (`Foo.` / `Foo::` / `Foo#`) while the user is
 * typing, resolving to an empty query that callers must not send to a provider
 * (tsserver treats an empty query as match-all). Anything that is not a
 * qualified identifier keeps the legacy raw-query behavior.
 */
export function symbolQueryForProviders(text: string): ProviderSymbolQuery {
  const trimmed = text.trim()
  const parsed = parseSymbolReference(trimmed)
  if (parsed) {
    return {
      query: parsed.name,
      filterText: parsed.name,
      container: parsed.container,
      full: parsed.full,
    }
  }
  const withoutCall = stripTrailingCall(trimmed) ?? trimmed
  const segments = withoutCall.split(SEPARATOR)
  if (segments.length > 1) {
    const name = segments.pop()
    if (name === '' && segments.every((segment) => IDENTIFIER_SEGMENT.test(segment))) {
      return { query: '', filterText: '', container: segments, full: withoutCall }
    }
  }
  return { query: trimmed, filterText: trimmed, container: [], full: trimmed }
}
