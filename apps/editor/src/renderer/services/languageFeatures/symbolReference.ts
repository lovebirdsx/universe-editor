/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Inline-code symbol references — the cross-language lookup shared by the
 *  markdown preview and the editor definition provider.
 *
 *  A reference like `Foo.bar()` is resolved against every registered workspace
 *  symbol provider (TS/JS, markdown headings, …), then narrowed to exact
 *  name/container matches. The provider query deliberately uses only the last
 *  name segment (`bar`), because language servers rank bare names better than
 *  qualified ones; the caller-facing exact match re-applies the qualifier.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken, CancellationTokenSource, URI } from '@universe-editor/platform'
import { looksLikeFilePath } from '../acp/filePathLink.js'
import { MonacoLoader } from '../../workbench/editor/monaco/MonacoLoader.js'
import {
  workspaceSymbolsToEntries,
  type WorkspaceSymbolEntry,
} from './typescript/lspMonacoConvert.js'
import type { ILanguageFeaturesService } from './LanguageFeaturesService.js'

/** Long enough for deeply qualified names, short enough to skip prose. */
const MAX_REFERENCE_LENGTH = 200
/** Total inline-code cap including call arguments, to keep the scan bounded. */
const MAX_REFERENCE_TEXT_LENGTH = 1000
/** Per-provider budget; a workspace-scanning provider must not block a click. */
export const SYMBOL_PROVIDER_TIMEOUT_MS = 5_000
const CACHE_TTL_MS = 10_000
const HEADING_PREFIX = /^#{1,6}\s+/
const SEPARATOR = /\.|::|#/
const CONTAINER_SEPARATOR = /\.|::|#|\//
const PLAIN_REFERENCE =
  /^[\p{ID_Start}_$][\p{ID_Continue}$]*(?:(?:\.|::|#)[\p{ID_Start}_$][\p{ID_Continue}$]*)*$/u

interface CacheEntry {
  readonly expiresAt: number
  readonly entries: readonly WorkspaceSymbolEntry[]
}

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<readonly WorkspaceSymbolEntry[]>>()

/** Test hook: drop cached provider results between cases. */
export function _resetSymbolReferenceCacheForTests(): void {
  cache.clear()
  inflight.clear()
}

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
  /** Qualifier segments the entry must end with; empty means unqualified. */
  readonly container: readonly string[]
  /** Full query without the trailing call suffix. */
  readonly full: string
}

const IDENTIFIER_SEGMENT = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u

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

function stripHeadingPrefix(name: string): string {
  return name.replace(HEADING_PREFIX, '')
}

function containerSegments(containerName: string): readonly string[] {
  return containerName.length === 0 ? [] : containerName.split(CONTAINER_SEPARATOR)
}

function endsWithSegments(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length > haystack.length) return false
  const offset = haystack.length - needle.length
  return needle.every((segment, index) => haystack[offset + index] === segment)
}

/** Whether an entry belongs to the qualifier, matching the container suffix. */
export function entryMatchesContainer(
  entry: WorkspaceSymbolEntry,
  container: readonly string[],
): boolean {
  if (container.length === 0) return true
  return endsWithSegments(containerSegments(entry.containerName), container)
}

/**
 * Providers that report a qualified name (e.g. a markdown heading
 * `# Foo.bar`) carry the qualifier in `name`, not `containerName`. Match those
 * by prefix so live typing `Foo.Dis` still finds `Foo.DispatchEvent`.
 */
export function entryNameMatchesFullQuery(entry: WorkspaceSymbolEntry, full: string): boolean {
  if (full.length === 0) return false
  return stripHeadingPrefix(entry.name).startsWith(full)
}

/**
 * Narrow provider results to the references that actually target `text`.
 * Unqualified names match on the symbol name alone; qualified names require the
 * container suffix to line up (`Foo.bar` matches containerName `Foo` or
 * `App.Foo`). Markdown heading symbols carry a literal `# ` prefix — compare
 * their displayed text so `` `Alpha` `` can jump to `# Alpha`.
 */
export function matchSymbolEntries(
  entries: readonly WorkspaceSymbolEntry[],
  text: string,
): WorkspaceSymbolEntry[] {
  const reference = parseSymbolReference(text)
  if (!reference) return []
  const seen = new Set<string>()
  const out: WorkspaceSymbolEntry[] = []
  for (const entry of entries) {
    const displayedName = stripHeadingPrefix(entry.name)
    const fullName = stripHeadingPrefix(reference.full)
    const matchesFull = entry.name === reference.full || displayedName === fullName
    const matchesName = entry.name === reference.name || displayedName === reference.name
    if (!matchesFull && !matchesName) continue
    if (!matchesFull && reference.container.length > 0) {
      if (!entryMatchesContainer(entry, reference.container)) continue
    }
    const key = `${entry.uri.toString()}|${entry.range.startLineNumber}|${entry.range.startColumn}|${entry.containerName}|${entry.name}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

/** Query one provider, racing a deadline so a hung server cannot pin the caller. */
function provideOne(
  provider: ReturnType<ILanguageFeaturesService['getWorkspaceSymbolProviders']>[number],
  query: string,
  monacoNs: Awaited<ReturnType<typeof MonacoLoader.ensureInitialized>>,
  parentToken: CancellationToken,
): Promise<readonly WorkspaceSymbolEntry[]> {
  if (parentToken.isCancellationRequested) return Promise.resolve([])
  const cts = new CancellationTokenSource(parentToken)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<readonly WorkspaceSymbolEntry[]>((resolve) => {
    timer = setTimeout(() => {
      cts.cancel()
      resolve([])
    }, SYMBOL_PROVIDER_TIMEOUT_MS)
  })
  const queryPromise = Promise.resolve()
    .then(() => provider.provideWorkspaceSymbols(query, cts.token))
    .then((symbols) => workspaceSymbolsToEntries(symbols, monacoNs))
    .catch(() => [] as readonly WorkspaceSymbolEntry[])
  return Promise.race([queryPromise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
    cts.dispose()
  })
}

async function queryProviders(
  languageFeatures: ILanguageFeaturesService,
  query: string,
  token: CancellationToken | undefined,
): Promise<readonly WorkspaceSymbolEntry[]> {
  const providers = languageFeatures.getWorkspaceSymbolProviders()
  if (providers.length === 0) return []
  const monacoNs = await MonacoLoader.ensureInitialized()
  if (token?.isCancellationRequested) return []
  const parent = token ?? CancellationToken.None
  const results = await Promise.all(
    providers.map((provider) => provideOne(provider, query, monacoNs, parent)),
  )
  if (token?.isCancellationRequested) return []
  return results.flat()
}

/**
 * Resolve `text` against every workspace symbol provider and return the exact
 * matches (already deduped). Non-empty results are cached briefly: Monaco's
 * Ctrl/Cmd-hover probe calls the definition provider repeatedly while the mouse
 * moves, and every call would otherwise re-query tsserver.
 */
export async function resolveSymbolReference(
  languageFeatures: ILanguageFeaturesService,
  text: string,
  token?: CancellationToken,
): Promise<readonly WorkspaceSymbolEntry[]> {
  const reference = parseSymbolReference(text)
  if (!reference) return []
  const providerCount = languageFeatures.getWorkspaceSymbolProviders().length
  const key = `${providerCount}|${reference.full}`
  const now = Date.now()
  const cached = cache.get(key)
  if (cached && cached.expiresAt > now) return matchSymbolEntries(cached.entries, text)
  const running = inflight.get(key)
  if (running) {
    const entries = await running
    return matchSymbolEntries(entries, text)
  }
  const promise = queryProviders(languageFeatures, reference.name, token).then((entries) => {
    const matched = matchSymbolEntries(entries, text)
    // Cache only positive results: a missing symbol may simply mean its language
    // extension has not activated yet, and a pinned empty result would keep the
    // click failing after the provider registers.
    if (matched.length > 0)
      cache.set(key, { entries: [...matched], expiresAt: Date.now() + CACHE_TTL_MS })
    return matched
  })
  inflight.set(key, promise)
  try {
    return await promise
  } finally {
    inflight.delete(key)
  }
}

/** Convert a resolved entry to a platform URI + 1-based position. */
export function symbolEntryLocation(entry: WorkspaceSymbolEntry): {
  readonly uri: URI
  readonly lineNumber: number
  readonly column: number
} {
  return {
    uri: URI.parse(entry.uri.toString()),
    lineNumber: entry.range.startLineNumber,
    column: entry.range.startColumn,
  }
}
