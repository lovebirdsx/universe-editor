/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  File-path detection for rendered markdown — recognizes bare filesystem paths
 *  in plain text (e.g. `src/foo/bar.ts:10:5`) so they can become clickable links.
 *
 *  Two layers on purpose:
 *    - The strict regex grammar below is the fast pre-filter. It never lets a
 *      space into a path segment, because `(SEG+ ?)*`-style quantifiers would
 *      re-introduce the `(a+)+` catastrophic backtracking that once froze the
 *      renderer on an 8KB base64 data URL (see filePathLink.test.ts).
 *    - `matchFilePathAt` / `findFilePaths` then extend a strict match across
 *      spaces with a deterministic, single-pass scanner. A space-separated word
 *      is absorbed only when it is followed by a directory separator, a known
 *      extension, or a `:line[:col]` suffix — so `C:\repo is great` stops at
 *      `C:\repo` while `…\Universe Editor\triggers\runs\…` links whole.
 *
 *  Bounded contexts (explicit markdown links, images, angle autolinks, inline
 *  code, `@` mentions) already have a delimiter, so they use the looser
 *  `parseBoundedPath`: spaces and ASCII parens are allowed inside segments.
 *
 *  The grammar mirrors the terminal's link provider: Windows/Unix absolute
 *  paths, relative paths that carry at least one directory separator, and an
 *  optional `:line[:col]` / `:line-endLine` / `:line/line…` / `:line,line…` /
 *  `(line,col)` location suffix, optionally followed by an ignored `@ref`
 *  version/branch tag (`path:212@base`). A bare filename (no
 *  directory separator) is accepted only when it carries a location suffix
 *  (`StructCodec.ts:166-186`) — that makes it unambiguous enough for prose. The
 *  directory-separator rule otherwise keeps bare words like `package.json` or
 *  `index.ts` from being mistaken for links. Backtick-bounded inline code is a
 *  delimited context, so `matchFullFilePath` may accept a whole-span bare
 *  filename with a known extension even without a location. Explicit markdown
 *  links (`[x](index.ts)`) bypass this and are always treated as paths, since
 *  they signal intent.
 *--------------------------------------------------------------------------------------------*/

// Known file extensions, alphabetical. Order is irrelevant because EXT_TAIL
// anchors the end of the extension (see below) — the regex backtracks to the
// longest valid extension regardless of listing order.
const EXT_LIST = [
  'astro',
  'avif',
  'bash',
  'bmp',
  'c',
  'cc',
  'cfg',
  'cjs',
  'conf',
  'cpp',
  'cs',
  'css',
  'csv',
  'cts',
  'dart',
  'elm',
  'env',
  'ex',
  'exs',
  'fish',
  'gif',
  'go',
  'gradle',
  'graphql',
  'h',
  'hpp',
  'hs',
  'htm',
  'html',
  'ico',
  'ini',
  'java',
  'jpeg',
  'jpg',
  'js',
  'json',
  'json5',
  'jsonc',
  'jsonl',
  'jsx',
  'kt',
  'kts',
  'less',
  'lua',
  'md',
  'mdx',
  'mjs',
  'mts',
  'php',
  'pl',
  'png',
  'properties',
  'proto',
  'ps1',
  'py',
  'pyi',
  'r',
  'rb',
  'rs',
  'sass',
  'scala',
  'scss',
  'sh',
  'sql',
  'styl',
  'svelte',
  'svg',
  'swift',
  'tf',
  'toml',
  'ts',
  'tsx',
  'txt',
  'vue',
  'webp',
  'xml',
  'yaml',
  'yml',
  'zig',
  'zsh',
] as const

const EXTS = EXT_LIST.join('|')
const EXT_SET: ReadonlySet<string> = new Set(EXT_LIST)

// The extension must be followed by a non-extension character (or end / a
// location suffix). Without this, `.jsonl` matches `js` and leaves `onl`, and
// `.css` matches `cs` leaving `s`. The negative lookahead forces the regex to
// extend to the longest valid extension.
const EXT_TAIL = '(?![A-Za-z0-9])'
const EXT = `\\.(?:${EXTS})${EXT_TAIL}`

// Characters never allowed inside a path segment: whitespace & control chars,
// quotes, angle brackets, shell/glob metacharacters, markdown / clause
// punctuation (backtick, parens, brackets, comma, semicolon, braces) and EVERY
// non-ASCII char. Excluding these stops a bare path from crossing an inline-code
// boundary or swallowing the surrounding prose. Non-ASCII is added back in a
// controlled way below (NAL) — this base class stays ASCII-only so the two
// building blocks are disjoint (no overlapping alternation → no backtracking).
const NON_SEG = '\\s\\x00-\\x1f"\'`<>|*?,;{}()\\[\\]\\u0080-\\uffff'
// Segment for absolute paths. Excludes the path separators '/' and '\' (a
// segment can't span a directory boundary) while still allowing ':' — a raw
// colon may appear inside a segment; the Windows drive prefix and the :line
// suffix are matched separately. Excluding the separators is CRITICAL: when SEG
// could itself contain '/', the `(?:SEG+/)*SEG+` alternations in WIN_ABS/UNIX_ABS
// degenerated into a classic `(a+)+` shape and backtracked catastrophically
// (exponentially) on slash-dense non-path text — e.g. an 8KB base64 `data:` URL
// pasted into a message froze the renderer for tens of seconds.
const SEG = `[^${NON_SEG}/\\\\]`
// Segment for the relative grammar: additionally bars ':' so a segment can't eat
// the location suffix. (Separators are already excluded by SEG above.)
const REL_SEG = `[^${NON_SEG}:/\\\\]`

// A Non-ASCII Letter/number (CJK ideographs, kana, etc.) — but NOT full-width
// punctuation (`（）·——…`, which are \p{P}/\p{S}), so those stay path boundaries.
// The negative lookahead makes this class DISJOINT from SEG/REL_SEG (which are
// ASCII-only): `(?:SEG|NAL)` is therefore an unambiguous either/or with no shared
// character, so `(?:SEG|NAL)+` can't backtrack across the alternation. Requires
// the `u` flag on every regex that embeds it (all the *_U regexes below).
const NAL = `(?:(?![\\x00-\\x7f])[\\p{L}\\p{N}])`
// CJK-aware segments: an ASCII path char OR a non-ASCII letter/number. Used for
// grammars that should recognize Chinese file/dir names (`项目文档/2026q1.md`).
const CJK_SEG = `(?:${SEG}|${NAL})`
const CJK_REL_SEG = `(?:${REL_SEG}|${NAL})`

// Windows absolute:   C:\path\file.ts  or  C:/path/file.ts
const WIN_ABS = `[A-Za-z]:[/\\\\](?:${CJK_SEG}+[/\\\\])*${CJK_SEG}+${EXT}`
// Unix absolute or relative dot-slash:  /path/file.ts  ./path/file.ts  ../path/file.ts
const UNIX_ABS = `\\.{0,2}/(?:${CJK_SEG}+/)*${CJK_SEG}+${EXT}`
// Relative with at least one dir component:  src/foo/bar.ts  项目文档/2026q1.md
// Segment caps bound the scanner's retry cost on dot-dense tokens; a filesystem
// segment is limited to 255 bytes anyway.
const REL = `(?:${CJK_REL_SEG}{1,255}[/\\\\])+${CJK_REL_SEG}{1,255}${EXT}`
// Extension-less variants. `@` mentions are explicit file references so they may
// omit a known extension; bare non-`@` relative paths still require a known
// extension to avoid turning prose like `中文/中文/中文` into links.
const WIN_ABS_NO_EXT = `[A-Za-z]:[/\\\\](?:${CJK_SEG}+[/\\\\])*${CJK_SEG}+`
const UNIX_ABS_NO_EXT = `\\.{0,2}/(?:${CJK_SEG}+/)*${CJK_SEG}+`
const REL_NO_EXT = `(?:${CJK_REL_SEG}{1,255}[/\\\\])+${CJK_REL_SEG}{1,255}`

// Absolute directory paths WITHOUT the known-extension requirement: a drive
// prefix / leading slash is unambiguous filesystem intent and the target may be
// a directory (`E:\repo\release`, `/etc/app/config`), mirroring what
// looksLikeFilePath already accepts for explicit hrefs. Colon-free segments
// (CJK_REL_SEG) keep a `:line` suffix from being eaten by the final segment.
// Ordered FIRST in the grammar so a directory whose segment happens to look
// like an extension (`E:\a\b.md\release`) links whole instead of truncating at
// the pseudo-extension.
const WIN_ABS_DIR = `[A-Za-z]:[/\\\\](?:${CJK_REL_SEG}+[/\\\\])*${CJK_REL_SEG}+`
const UNIX_ABS_DIR = `\\.{0,2}/(?:${CJK_REL_SEG}+/)*${CJK_REL_SEG}+`

// Optional :line[:col] | :line-endLine | :line/line… | :line,line… | (line,col),
// each optionally followed by an ignored `@ref` version/branch tag. The colon
// form accepts a column (`:9:17`), an end line for a range (`:9-17`), or a
// slash/comma list that targets the first line (`:389/392/455`, `:389,392,455`);
// the two list separators do not mix. The paren form stays `(line,col)` only — a
// `(9,17)` range would be ambiguous with column 17. `@ref` is the tail of the
// location (not a path suffix): `path:212@base` works while `path@base` stays
// unrecognized, keeping real `@` in file names (`@scope/pkg`, `foo@bar.ts`) safe.
// Refs start with an ASCII alphanumeric, may contain `._/-`, and must not end in
// `.` or `/` so sentence punctuation and trailing separators stay prose.
const REF_ATOM = '[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9_-])?'
const REF_SUFFIX = `(?:@${REF_ATOM})?`
const LOC_BODY = `(?::(\\d+)(?:(?:/\\d+)+|(?:,\\d+)+|:(\\d+)|-(\\d+))?|\\((\\d+)(?:,(\\d+))?\\))${REF_SUFFIX}`
const LOC = `(?:${LOC_BODY})?`
const LOC_SPLIT_RE = new RegExp(`^(.*?)${LOC}$`)
const MARKDOWN_TARGET_RE = /\.(?:md|markdown|mdx)$/i
// A `#L…` selection fragment with a trailing `@ref`; the ref is stripped before
// the selection fragment is parsed, so `path#L212@base` still targets line 212.
const SELECTION_FRAGMENT_REF_RE = new RegExp(
  `^(L?\\d+(?:,\\d+)?(?:-L?\\d+(?:,\\d+)?)?)(?:@${REF_ATOM})$`,
)

/**
 * The path-with-optional-location pattern, for consumers that need the raw
 * strict grammar. This is the STRICT, space-free pre-filter — new consumers
 * should use {@link matchFilePathAt} / {@link findFilePaths}, which extend
 * matches across conservative spaces.
 */
export const FILE_PATH_PATTERN = `(${WIN_ABS_DIR}|${UNIX_ABS_DIR}|${WIN_ABS}|${UNIX_ABS}|${REL})${LOC}`

// Anchored at a caller-chosen index (sticky flag `y`) so the scanner never has
// to slice the remaining text. Both flavors carry NAL, so both need `u`.
const FILE_PATH_AT_RE = new RegExp(
  `(${WIN_ABS_DIR}|${UNIX_ABS_DIR}|${WIN_ABS}|${UNIX_ABS}|${REL})${LOC}`,
  'uy',
)
const AT_FILE_PATH_AT_RE = new RegExp(
  `@(${WIN_ABS_NO_EXT}|${UNIX_ABS_NO_EXT}|${REL_NO_EXT})${LOC}`,
  'uy',
)
// Extension-less relative prefixes are tried only after the strict grammar
// fails. They let `assets/my pic.png` / `docs/My Folder/readme.md` start a
// match; buildMatch rejects the prefix again unless the space scanner finds a
// path signal, so `and/or` / `2024/01/02` stay text.
const RELAXED_PATH_AT_RE = new RegExp(
  `(${WIN_ABS_DIR}|${UNIX_ABS_DIR}|${WIN_ABS}|${UNIX_ABS}|${REL_NO_EXT})`,
  'uy',
)
// Must-hit location suffix, used by the space scanner at the end of a word.
const LOC_AT_RE = new RegExp(LOC_BODY, 'uy')
// A bare filename with a known extension (no directory separator). It is only
// accepted when the caller opts in via FindFilePathsOptions: prose mentions of
// `package.json` / `index.ts` are common, so the default grammar keeps the
// directory-separator rule. This CJK-aware form is for delimited contexts
// (whole-span inline code, a Mermaid label); the prose/scanner form below is
// ASCII-first and length-capped for linear-time probing.
const BARE_FILE = `${CJK_REL_SEG}+${EXT}`
const BARE_FILE_ONLY_RE = new RegExp(`^${BARE_FILE}$`, 'u')
// Inline prose accepts a bare filename only when it carries a location, which
// makes `StructCodec.ts:166-186` a deliberate reference rather than a passing
// mention. The ASCII-first character keeps `见StructCodec.ts:12` from swallowing
// the CJK prefix (the previous-character guard already rejects the mid-word
// start), and the 255-char stem cap keeps the per-character probe linear on
// dot-dense tokens such as `a.` repeated thousands of times.
const BARE_FILE_START_RE = /[A-Za-z0-9_]/
const BARE_PROSE_FILE = `[A-Za-z0-9_]${CJK_REL_SEG}{0,254}${EXT}`
const BARE_PROSE_FILE_AT_RE = new RegExp(`(${BARE_PROSE_FILE})${LOC_BODY}`, 'uy')
const AT_BARE_PROSE_FILE_AT_RE = new RegExp(`@(${BARE_PROSE_FILE})${LOC_BODY}`, 'uy')
const BARE_FILE_LOCATION_OPTIONS: FindFilePathsOptions = { allowBareFileLocation: true }
// Candidate discovery for findFilePaths: REL_NO_EXT is a superset of REL, so a
// single global pass sees both strict and space-extendable starts. The bare
// variant is only used when the caller opts into location-bearing bare names;
// keeping it out of the default grammar avoids the extra backtracking cost for
// every plain-text scan. BARE_PROSE_FILE is last so a real directory path wins
// at the same index and matches prose's ASCII-first/255-char bare grammar.
//
// SCAN_START_GUARD mirrors passesStartGuards inside the regex. Without it the
// global scanner retries from every character of a long token; with the bare
// branch reachable from large tool/MCP text that was enough to freeze the
// renderer (a 64KB minified/base64 token took tens of seconds). The relative
// segment caps likewise bound the retry cost on dot-dense tokens.
const SCAN_START_GUARD = '(?<![A-Za-z0-9_\\p{L}\\p{N}/])'
const SCAN_PREFIX = `${SCAN_START_GUARD}(${WIN_ABS_DIR}|${UNIX_ABS_DIR}|${WIN_ABS}|${UNIX_ABS}|${REL_NO_EXT}`
const SCAN_RE = new RegExp(`${SCAN_PREFIX})${LOC}`, 'gu')
const SCAN_BARE_RE = new RegExp(`${SCAN_PREFIX}|${SCAN_START_GUARD}${BARE_PROSE_FILE})${LOC}`, 'gu')

// Preceding-char guard: a CJK letter/number just before the match means we're
// mid-word (`我的读/写` must not start a path at `读`). ASCII word chars are
// handled by a separate cheap test.
const PREV_CJK_RE = new RegExp(`^${NAL}$`, 'u')

export interface FilePathMatch {
  /** Full matched text including any location suffix. */
  readonly full: string
  /** The path portion (no location suffix). */
  readonly path: string
  readonly line: number | undefined
  readonly col: number | undefined
  readonly endLine: number | undefined
}

/** A {@link FilePathMatch} found by {@link findFilePaths}, with its text range. */
export interface FilePathScanMatch extends FilePathMatch {
  readonly index: number
  readonly end: number
}

/**
 * Opt-in relaxations for {@link findFilePaths}. The default grammar requires a
 * directory separator on relative paths to keep prose words like `package.json`
 * plain; structured surfaces can allow the two bare-filename forms below.
 * {@link matchFilePathAt} already accepts a location-bearing bare filename in
 * prose regardless of these options.
 */
export interface FindFilePathsOptions {
  /**
   * Recognize a bare filename that carries a location (`Foo.ts:12`,
   * `Foo.ts:12:5`, `Foo.ts:12-34`) anywhere in the text. A bare filename
   * without a location stays unrecognized.
   */
  readonly allowBareFileLocation?: boolean
  /**
   * Recognize a bare filename without a location when the entire trimmed text
   * is exactly that filename (`Foo.ts`). Use this for structured contexts such
   * as one Mermaid label line; a name inside a sentence stays plain.
   */
  readonly allowBareFileName?: boolean
}

export interface FilePathTarget {
  readonly path: string
  readonly line?: number
  readonly col?: number
  readonly endLine?: number
  readonly fragment?: string
}

/** The line/column/end-line carried by the {@link LOC} location suffix. */
export interface FilePathLocation {
  readonly line: number | undefined
  readonly col: number | undefined
  readonly endLine: number | undefined
}

interface LocationMatch extends FilePathLocation {
  readonly end: number
}

interface SpacedExtension extends FilePathLocation {
  /** End of the path (before any location suffix). */
  readonly pathEnd: number
  /** End of the whole match (including any location suffix). */
  readonly fullEnd: number
}

/**
 * Extract (line, col, endLine) from a match of any regex that embeds {@link LOC}.
 * The path is always capture group 1; {@link LOC}'s own groups are 2..6 — the
 * colon form captures line/col/endLine in 2/3/4, the paren form line/col in 5/6.
 */
export function parseFilePathLocation(m: RegExpExecArray): FilePathLocation {
  const line = parseInt(m[2] ?? m[5] ?? '', 10) || undefined
  const col = parseInt(m[3] ?? m[6] ?? '', 10) || undefined
  const endLine = parseInt(m[4] ?? '', 10) || undefined
  return { line, col, endLine }
}

/** Extract LOC fields from a bare {@link LOC_BODY} match (groups 1..5). */
function parseLocationGroups(m: RegExpExecArray): FilePathLocation {
  const line = parseInt(m[1] ?? m[4] ?? '', 10) || undefined
  const col = parseInt(m[2] ?? m[5] ?? '', 10) || undefined
  const endLine = parseInt(m[3] ?? '', 10) || undefined
  return { line, col, endLine }
}

export function stripFilePathLinkPrefix(href: string): string {
  return href.startsWith('@') && href.length > 1 ? href.slice(1) : href
}

/**
 * Unwrap a CommonMark angle-wrapped destination: `[x](<my file.md>)` stores the
 * target as `<my file.md>`, and paste/drop link generation (`encodeLinkTarget`)
 * emits exactly that form for paths with spaces or parens. Only one outer pair is
 * removed; the result still goes through the normal safety predicates.
 */
export function unwrapAngleDestination(href: string): string {
  const trimmed = href.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return trimmed.slice(1, -1).trim()
  }
  return href
}

/** True for a Windows drive-absolute path like `C:\foo` or `D:/foo` (one letter + `:` + separator). */
export function isWindowsDrivePath(p: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(p)
}

/**
 * Try to match a file path anchored at index {@link i} of {@link text}. Returns
 * `null` when no path starts there. Bare filenames are accepted only when they
 * carry a location suffix, so `StructCodec.ts:166-186` links while a standalone
 * `package.json` stays prose. Mirrors the inline parser's left-to-right scan so
 * it runs once per character at most.
 */
export function matchFilePathAt(text: string, i: number): FilePathMatch | null {
  if (!passesStartGuards(text, i)) return null
  const atPrefixed = text[i] === '@'
  const strict = execAt(atPrefixed ? AT_FILE_PATH_AT_RE : FILE_PATH_AT_RE, text, i)
  if (strict) return buildMatch(text, i, atPrefixed, strict)
  if (atPrefixed) {
    if (!BARE_FILE_START_RE.test(text[i + 1] ?? '')) return null
    const bare = execAt(AT_BARE_PROSE_FILE_AT_RE, text, i)
    return bare ? buildMatch(text, i, true, bare, BARE_FILE_LOCATION_OPTIONS) : null
  }
  const relaxed = execAt(RELAXED_PATH_AT_RE, text, i)
  if (relaxed) {
    const match = buildMatch(text, i, false, relaxed)
    if (match) return match
  }
  if (!BARE_FILE_START_RE.test(text[i] ?? '')) return null
  const bare = execAt(BARE_PROSE_FILE_AT_RE, text, i)
  return bare ? buildMatch(text, i, false, bare, BARE_FILE_LOCATION_OPTIONS) : null
}

/**
 * Match when the *entire* string is exactly one file path (plus optional
 * location). Used for backtick-wrapped inline code like `` `src/a.ts` ``. The
 * span is delimited, so a whole-span bare filename with a known extension
 * (`` `package.json` ``, `` `a.ts:196` ``) also counts; a bare filename inside
 * surrounding prose still does not. Because the whole string is bounded, this
 * form allows spaces and ASCII parens inside segments (`./my file.md`,
 * `C:\Program Files (x86)`).
 */
export function matchFullFilePath(text: string): FilePathMatch | null {
  return parseBoundedPath(text, {
    requireCleanFirstSegment: true,
    allowBareFileName: true,
  })
}

/**
 * True when an explicit markdown-link href (`[x](href)`) looks like a filesystem
 * path rather than a URL. Used to let `[doc](../foo.md)` resolve as a file.
 *
 * Absolute paths (Windows drive `D:/…`/`D:\…` or POSIX-absolute `/…`) count even
 * without a known extension, since the drive prefix / leading slash makes the
 * filesystem intent unambiguous and the target may well be a directory
 * (`[vscode](D:/workspace/vscode)`).
 */
export function looksLikeFilePath(href: string): boolean {
  const unwrapped = unwrapAngleDestination(href)
  const atPrefixed = unwrapped.startsWith('@')
  const target = stripFilePathLinkPrefix(unwrapped)
  // A Windows drive path (`D:\…`) superficially matches the URL-scheme test
  // below (`D:` reads as a scheme), so short-circuit it as a path first.
  if (isWindowsDrivePath(target)) return true
  // Split the fragment before the scheme test: `a.ts#L12` has no scheme, and
  // `a.ts:12` must be tested as a path before `a.ts:` reads as one.
  const { pathWithLocation } = splitFilePathFragment(target)
  if (pathWithLocation.length === 0) return false
  const pathPattern = atPrefixed
    ? `(?:${WIN_ABS_NO_EXT}|${UNIX_ABS_NO_EXT}|${REL_NO_EXT}|${CJK_REL_SEG}+${EXT})`
    : `(?:${WIN_ABS}|${UNIX_ABS}|${REL}|${CJK_REL_SEG}+${EXT})`
  // Both patterns carry the NAL class (\p{L}\p{N} + lookahead), which needs `u`.
  if (new RegExp(`^${pathPattern}${LOC}$`, 'u').test(pathWithLocation)) return true
  // POSIX-absolute paths (leading `/`) are filesystem paths even without an
  // extension — they too may point at a directory.
  if (pathWithLocation.startsWith('/')) return true
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return false // has a URL scheme
  // Space-bearing paths are only accepted here (explicit hrefs / autolinks),
  // never by the bare-text scanner unless the space word carries a path signal.
  return parseBoundedPath(pathWithLocation, { requireCleanFirstSegment: false }) !== null
}

/** Split a `path:line[:col]` / `path:line-endLine` / `path:line/line…` / `path(line,col)` href (with an optional ignored `@ref` suffix) into its parts. */
export function splitFilePathLocation(href: string): {
  path: string
  line: number | undefined
  col: number | undefined
  endLine: number | undefined
} {
  const m = LOC_SPLIT_RE.exec(href)
  if (!m) return { path: href, line: undefined, col: undefined, endLine: undefined }
  const { line, col, endLine } = parseFilePathLocation(m)
  return { path: m[1] ?? href, line, col, endLine }
}

/**
 * Strip a trailing `@ref` from a `#L…` selection fragment (`L212@base` → `L212`).
 * Markdown targets keep the raw fragment: `#L…` there is a page anchor, not a
 * line location. Shared by plain path links and `file:` URLs.
 */
export function stripLocationFragmentRef(fragment: string, targetPath: string): string {
  const path = LOC_SPLIT_RE.exec(targetPath)?.[1] ?? targetPath
  if (MARKDOWN_TARGET_RE.test(path)) return fragment
  return SELECTION_FRAGMENT_REF_RE.exec(fragment)?.[1] ?? fragment
}

/** Split an explicit markdown file href into path, optional location, and optional #fragment. */
export function splitFilePathTarget(href: string): FilePathTarget {
  const target = stripFilePathLinkPrefix(unwrapAngleDestination(href))
  const { pathWithLocation, fragment } = splitFilePathFragment(target)
  const { path, line, col, endLine } = splitFilePathLocation(pathWithLocation)
  return {
    path,
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(fragment !== undefined ? { fragment } : {}),
  }
}

/**
 * Find every bare file path in {@link text}, left to right. Used by the code
 * block post-processor, the terminal link provider, and the Mermaid linkifier so
 * all get the same space-aware grammar (and the same mid-word / URL-tail guards)
 * as rendered prose. Matches never overlap: after an accepted match the scan
 * jumps past it.
 *
 * Bare filenames are disabled by default; pass {@link FindFilePathsOptions} to
 * allow the location-bearing or whole-text forms.
 */
export function findFilePaths(
  text: string,
  options?: FindFilePathsOptions,
): readonly FilePathScanMatch[] {
  const out: FilePathScanMatch[] = []
  const scan = options?.allowBareFileLocation === true ? SCAN_BARE_RE : SCAN_RE
  scan.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = scan.exec(text)) !== null) {
    const start = m.index
    const candidateLength = m[0].length
    if (candidateLength === 0) {
      scan.lastIndex = start + 1
      continue
    }
    if (!passesStartGuards(text, start)) {
      scan.lastIndex = start + candidateLength
      continue
    }
    const match = buildMatch(text, start, false, m, options)
    if (match) {
      out.push({ ...match, index: start, end: start + match.full.length })
      scan.lastIndex = start + match.full.length
    } else {
      // Rejected candidates are extension-less relative prefixes (`and/or`,
      // `2024/01/02`) or bare filenames the caller did not opt into. Skipping
      // the whole candidate keeps the scan linear; any valid path inside it
      // would itself end in a known extension and would therefore have been
      // accepted as the longer match.
      scan.lastIndex = start + candidateLength
    }
  }
  if (out.length === 0 && options?.allowBareFileName === true) {
    const trimmedStart = text.length - text.trimStart().length
    const trimmed = text.trim()
    if (BARE_FILE_ONLY_RE.test(trimmed)) {
      out.push({
        full: trimmed,
        path: trimmed,
        line: undefined,
        col: undefined,
        endLine: undefined,
        index: trimmedStart,
        end: trimmedStart + trimmed.length,
      })
    }
  }
  return out
}

function splitFilePathFragment(href: string): {
  readonly pathWithLocation: string
  readonly fragment: string | undefined
} {
  const index = href.indexOf('#')
  if (index === -1) return { pathWithLocation: href, fragment: undefined }
  const pathWithLocation = href.slice(0, index)
  const fragment = stripLocationFragmentRef(href.slice(index + 1), pathWithLocation)
  return {
    pathWithLocation,
    fragment: fragment.length > 0 ? fragment : undefined,
  }
}

function passesStartGuards(text: string, i: number): boolean {
  // Avoid matching mid-token: a preceding ASCII word char (`xsrc/a.ts`) or a
  // preceding CJK letter/number (so `我的读/写` doesn't start a path at `读`).
  if (i > 0 && /[A-Za-z0-9_]/.test(text[i - 1] ?? '')) return false
  if (i > 0 && PREV_CJK_RE.test(text[i - 1] ?? '')) return false
  // A preceding '/' means we're the tail of something already scanned past —
  // e.g. the `/path` part of `https://host/path` — not a path start. (Interior
  // positions of a real match are never probed: the parser jumps past a match.)
  if (i > 0 && text[i - 1] === '/') return false
  // `</summary>` / `</etc/app/config>`: the '/' is XML closing-tag syntax, not
  // a path root. Only the `</` shape is blocked; `<C:\…>` (angle autolink) and
  // `<C:/…>` must still be able to start at the drive letter.
  if (i > 0 && text[i - 1] === '<' && text[i] === '/') return false
  return true
}

function execAt(re: RegExp, text: string, i: number): RegExpExecArray | null {
  re.lastIndex = i
  const m = re.exec(text)
  return m && m.index === i ? m : null
}

/**
 * Build a match from a regex hit and, when the hit is a directory-shaped prefix,
 * try to extend it across spaces. Strict hits that already end in a known
 * extension are never extended — `C:\a\b.md c/d.ts` must stay two things, not
 * one path.
 */
function buildMatch(
  text: string,
  start: number,
  atPrefixed: boolean,
  m: RegExpExecArray,
  options?: FindFilePathsOptions,
): FilePathMatch | null {
  const basePath = m[1] ?? ''
  if (basePath.length === 0) return null
  const pathStart = start + (atPrefixed ? 1 : 0)
  const baseEnd = pathStart + basePath.length
  const fullEnd = start + m[0].length
  const baseLocation = parseFilePathLocation(m)
  const strict: FilePathMatch = {
    full: text.slice(start, fullEnd),
    path: basePath,
    line: baseLocation.line,
    col: baseLocation.col,
    endLine: baseLocation.endLine,
  }
  const bare = !isRootedPath(basePath) && !basePath.includes('/') && !basePath.includes('\\')
  if (bare) {
    // A bare filename is only a path when it carries a location the caller
    // opted into. Without a location it stays plain; the whole-text form is
    // handled after the scan in findFilePaths.
    return baseLocation.line !== undefined && options?.allowBareFileLocation === true
      ? strict
      : null
  }
  if (fullEnd > baseEnd) return strict // already carries a location suffix
  if (endsWithKnownExtension(basePath)) return strict

  const rooted = atPrefixed || isRootedPath(basePath)
  if (!rooted && !basePath.includes('/') && !basePath.includes('\\')) return null

  const extension = extendSpacedPath(text, baseEnd)
  if (extension) {
    const candidatePath = text.slice(pathStart, extension.pathEnd)
    if (rooted || endsWithKnownExtension(candidatePath)) {
      return {
        full: text.slice(start, extension.fullEnd),
        path: candidatePath,
        line: extension.line,
        col: extension.col,
        endLine: extension.endLine,
      }
    }
    return null
  }
  return rooted ? strict : null
}

/**
 * Conservative space extension. Walks forward from the end of a strict match
 * and absorbs:
 *   - ordinary separator + segment runs (`…\Universe Editor\triggers`);
 *   - a space word followed by `/`/`\` and a non-space segment char;
 *   - a space word followed by a location suffix;
 *   - a space word that itself ends in a known extension (`my report.md`).
 * Everything else stops the match, so prose after a path is preserved:
 * `E:\repo\release 目录` and `C:\repo is great` stop before the space word.
 */
function extendSpacedPath(text: string, baseEnd: number): SpacedExtension | null {
  let pos = baseEnd
  let lastEnd = baseEnd
  let extended = false
  while (pos < text.length) {
    const ch = text[pos]
    if (ch === '/' || ch === '\\') {
      const next = scanSegment(text, pos + 1)
      if (next === pos + 1) break
      pos = next
      lastEnd = pos
      continue
    }
    if (ch !== ' ') break

    let wordStart = pos
    while (wordStart < text.length && text[wordStart] === ' ') wordStart++
    const wordEnd = scanSegment(text, wordStart)
    if (wordEnd === wordStart) break
    const after = text[wordEnd]

    if ((after === '/' || after === '\\') && text[wordEnd + 1] !== ' ') {
      extended = true
      lastEnd = wordEnd
      pos = wordEnd
      continue
    }
    const loc = matchLocationAt(text, wordEnd)
    if (loc) {
      return {
        pathEnd: wordEnd,
        fullEnd: loc.end,
        line: loc.line,
        col: loc.col,
        endLine: loc.endLine,
      }
    }
    if (endsWithKnownExtensionAt(text, wordStart, wordEnd)) {
      return {
        pathEnd: wordEnd,
        fullEnd: wordEnd,
        line: undefined,
        col: undefined,
        endLine: undefined,
      }
    }
    break
  }
  if (!extended) return null
  const loc = matchLocationAt(text, lastEnd)
  return {
    pathEnd: lastEnd,
    fullEnd: loc?.end ?? lastEnd,
    line: loc?.line,
    col: loc?.col,
    endLine: loc?.endLine,
  }
}

/** Scan one path segment, returning the index just past it. */
function scanSegment(text: string, start: number): number {
  let i = start
  while (i < text.length) {
    const cp = text.codePointAt(i)
    if (cp === undefined) break
    const ch = String.fromCodePoint(cp)
    if (!isSegmentChar(ch)) break
    i += ch.length
  }
  return i
}

/**
 * A path-segment character: ASCII printable except whitespace, quotes, angle
 * brackets, shell/markdown delimiters; non-ASCII only letters/numbers (CJK is
 * allowed, full-width punctuation and emoji are boundaries).
 */
function isSegmentChar(ch: string): boolean {
  if (ch === '/' || ch === '\\' || ch === ':') return false
  const cp = ch.codePointAt(0)
  if (cp === undefined) return false
  if (cp < 0x80) return !/[\s\x00-\x1f"'`<>|*?,;{}()\[\]]/.test(ch)
  return /^[\p{L}\p{N}]$/u.test(ch)
}

/** Bounded contexts additionally accept spaces and ASCII parentheses. */
function isBoundedSegmentChar(ch: string): boolean {
  return isSegmentChar(ch) || ch === ' ' || ch === '(' || ch === ')'
}

function isRootedPath(p: string): boolean {
  return isWindowsDrivePath(p) || p.startsWith('/') || p.startsWith('./') || p.startsWith('../')
}

function matchLocationAt(text: string, i: number): LocationMatch | null {
  LOC_AT_RE.lastIndex = i
  const m = LOC_AT_RE.exec(text)
  if (!m) return null
  return { ...parseLocationGroups(m), end: i + m[0].length }
}

/** True when the final segment ends in one of {@link EXT_LIST}. */
function endsWithKnownExtension(path: string): boolean {
  let end = path.length
  while (end > 0 && (path[end - 1] === '/' || path[end - 1] === '\\')) end--
  const dot = path.lastIndexOf('.', end - 1)
  if (dot < 0) return false
  const separator = Math.max(path.lastIndexOf('/', dot), path.lastIndexOf('\\', dot))
  if (dot <= separator + 1) return false
  return EXT_SET.has(path.slice(dot + 1, end))
}

function endsWithKnownExtensionAt(text: string, start: number, end: number): boolean {
  return endsWithKnownExtension(text.slice(start, end))
}

interface BoundedPathOptions {
  readonly splitFragment?: boolean
  /** Inline code may be prose: reject a first segment that itself contains a space. */
  readonly requireCleanFirstSegment?: boolean
  /**
   * Accept a whole-span bare filename with a known extension (with or without a
   * location). Inline code is delimited, so `` `package.json` `` is intentional;
   * a bare word inside prose still requires the directory-separator grammar.
   */
  readonly allowBareFileName?: boolean
}

/**
 * Validate an already-delimited path (explicit href, image src, autolink,
 * inline code). Spaces and ASCII parens are allowed inside segments; absolute
 * paths may omit an extension (directory), relative paths still need a directory
 * separator (except an explicit href naming a spaced same-directory file with a
 * known extension, or a whole-span bare filename the caller opted into) and —
 * unless they are `@` mentions — a known extension.
 */
function parseBoundedPath(input: string, options?: BoundedPathOptions): FilePathMatch | null {
  const target = unwrapAngleDestination(input)
  if (target.length === 0) return null
  const atPrefixed = target.startsWith('@')
  let body = stripFilePathLinkPrefix(target)
  if (options?.splitFragment === true) {
    body = splitFilePathFragment(body).pathWithLocation
  }
  const { path, line, col, endLine } = splitFilePathLocation(body)
  const cleanFirstSegment = options?.requireCleanFirstSegment === true
  const allowBareFileName = options?.allowBareFileName === true
  if (!isBoundedPathBody(path, atPrefixed, cleanFirstSegment, allowBareFileName)) {
    return null
  }
  return { full: target, path, line, col, endLine }
}

function isBoundedPathBody(
  path: string,
  atPrefixed: boolean,
  requireCleanFirstSegment: boolean,
  allowBareFileName: boolean,
): boolean {
  if (path.length === 0) return false
  const drive = isWindowsDrivePath(path)
  // A non-drive scheme (`javascript:`, `file:`, `data:`) is never a path.
  if (!drive && /^[a-z][a-z0-9+.-]*:/i.test(path)) return false

  let rest = path
  let rooted = false
  if (drive) {
    rooted = true
    rest = path.slice(3)
  } else if (path.startsWith('/')) {
    rooted = true
    rest = path.slice(1)
  } else if (path.startsWith('./') || path.startsWith('../')) {
    rooted = true
  }

  const segments = rest.split(/[/\\]/)
  if (segments.length === 0) return false
  for (const segment of segments) {
    if (segment.length === 0) return false
    if (segment !== segment.trim()) return false
    for (const ch of segment) {
      if (!isBoundedSegmentChar(ch)) return false
    }
  }

  if (!rooted) {
    const hasSeparator = path.includes('/') || path.includes('\\')
    if (!hasSeparator) {
      // Delimited whole-span inline code may name a file in the same directory
      // (`` `package.json` ``, `` `a.ts:196` ``). A spaced name still only passes
      // for an explicit href: inline code can be prose.
      if (allowBareFileName && BARE_FILE_ONLY_RE.test(path)) return true
      return !requireCleanFirstSegment && path.includes(' ') && endsWithKnownExtension(path)
    }
    if (!atPrefixed && !endsWithKnownExtension(path)) return false
    if (requireCleanFirstSegment && (segments[0]?.includes(' ') ?? false)) return false
  }
  return true
}
