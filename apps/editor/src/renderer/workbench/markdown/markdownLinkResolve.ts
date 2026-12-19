/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Pure helpers for resolving a file path clicked inside rendered markdown. Kept
 *  free of React / services so the candidate-ordering and search-pattern rules
 *  can be unit-tested in isolation; the hook (useMarkdownFileLink) wires these to
 *  IFileService / IFileSearchService / IQuickAccessController.
 *
 *  Resolution strategy (mirrors how an editor opens a path the user typed):
 *    1. Try concrete candidates in order — an absolute path (in a remote
 *       workspace, first under the workspace's scheme/authority), the path
 *       relative to the markdown source's directory, then relative to the
 *       workspace root. The first that exists on disk opens immediately (fast
 *       path: no search).
 *    2. Only if none exist, fall back to a workspace file search. One hit opens
 *       directly; several hits hand off to Go to File (prefilled) so the user
 *       picks; zero hits surfaces a "not found" notification.
 *--------------------------------------------------------------------------------------------*/

import {
  absolutePathToWorkspaceUri,
  expandHomeDir,
  parseSelectionFragment,
  URI,
} from '@universe-editor/platform'
import { splitFilePathLocation, stripLocationFragmentRef } from '../../services/acp/filePathLink.js'

/** True for `C:\…`, `C:/…`, or a leading `/` (POSIX absolute). */
export function isAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(p) || p.startsWith('/')
}

function decodeMarkdownLinkPath(rawPath: string): string {
  if (!rawPath.includes('%')) return rawPath
  try {
    return decodeURIComponent(rawPath)
  } catch {
    return rawPath
  }
}

function markdownLinkPathVariants(rawPath: string): readonly string[] {
  const decoded = decodeMarkdownLinkPath(rawPath)
  return decoded === rawPath ? [rawPath] : [decoded, rawPath]
}

/**
 * Ordered, de-duplicated list of concrete URIs to probe for {@link rawPath}.
 * Relative paths are resolved against the markdown source directory first
 * (closest context wins), then the workspace root — matching how a path written
 * in a doc is usually meant. Absolute paths in a remote workspace probe the
 * workspace's scheme/authority first, with the local `file` URI as fallback.
 */
export function markdownLinkCandidates(
  rawPath: string,
  baseDir: URI | undefined,
  workspaceRoot: URI | undefined,
  homeDir?: string,
): URI[] {
  const out: URI[] = []
  const seen = new Set<string>()
  const push = (uri: URI): void => {
    const key = uri.toString()
    if (seen.has(key)) return
    seen.add(key)
    out.push(uri)
  }
  // The first non-file anchor (markdown source dir or workspace root) carries the
  // remote authority an absolute host path must inherit.
  const remoteBase = [baseDir, workspaceRoot].find((u) => u !== undefined && u.scheme !== 'file')
  // Expand a leading `~` before decoding so it applies to the literal path the
  // user wrote; the expanded absolute path then flows through the same
  // percent-decode variants as any other absolute path.
  const expanded = homeDir ? (expandHomeDir(rawPath, homeDir) ?? rawPath) : rawPath
  for (const path of markdownLinkPathVariants(expanded)) {
    if (isAbsolutePath(path)) {
      // agent/tool-reported paths are host paths: in a remote workspace probe the
      // workspace's scheme/authority first, URI.file is only the local fallback.
      push(absolutePathToWorkspaceUri(path, remoteBase))
      push(URI.file(path))
      continue
    }
    // Normalize separators so a Windows-style `a\b.ts` joins correctly.
    const rel = path.replace(/\\/g, '/')
    if (baseDir) push(URI.joinPath(baseDir, rel))
    if (workspaceRoot) push(URI.joinPath(workspaceRoot, rel))
  }
  return out
}

/**
 * Search pattern for the live enumeration / Go to File prefill: the path with
 * leading `./` and `../` segments stripped (they don't help a name search) and
 * separators normalized to `/`.
 */
export function searchPatternFor(rawPath: string): string {
  return decodeMarkdownLinkPath(rawPath)
    .split(/[/\\]/)
    .filter((s) => s.length > 0 && s !== '.' && s !== '..')
    .join('/')
}

function escapeGlob(value: string): string {
  return value.replace(/[*?[\]{}]/g, '\\$&')
}

/**
 * ripgrep glob for a workspace-wide suffix enumeration: `**\/<path>` matches
 * the path at any depth. The pattern is glob-escaped so a literal `[`/`{` in a
 * filename stays literal. rg globs are case-insensitive (`--iglob`); callers
 * still re-check the result with {@link isLinkSuffixMatch}.
 */
export function searchGlobFor(pattern: string): string {
  return `**/${escapeGlob(pattern)}`
}

/**
 * True when a workspace-relative path ends with the clicked path (or equals it).
 * This is the definitive check after the case-insensitive rg prefilter: a
 * query for `Client/TypeScript/package.json` must not accept
 * `Client/TypeScript/package-lock.json`.
 */
export function isLinkSuffixMatch(
  relPath: string,
  pattern: string,
  caseSensitive: boolean,
): boolean {
  const rel = relPath.replace(/\\/g, '/')
  const target = pattern.replace(/\\/g, '/')
  if (!caseSensitive) {
    const a = rel.toLowerCase()
    const b = target.toLowerCase()
    return a === b || a.endsWith(`/${b}`)
  }
  return rel === target || rel.endsWith(`/${target}`)
}

/** A line location synthesized from a link's fragment or visible text. */
export interface FileLinkSelection {
  readonly line: number
  readonly col: number
  readonly endLine?: number
}

/**
 * Decode a `#L196` / `#196` / `#L9,4-L17,2` fragment into a line location.
 * Only whole-fragment locations count, so a heading anchor never matches.
 */
export function fileLinkSelectionFromFragment(
  fragment: string | undefined,
): FileLinkSelection | undefined {
  if (fragment === undefined) return undefined
  const selection = parseSelectionFragment(fragment)
  if (selection === undefined) return undefined
  return {
    line: selection.startLineNumber,
    col: selection.startColumn,
    ...(selection.endLineNumber !== undefined ? { endLine: selection.endLineNumber } : {}),
  }
}

const LABEL_WRAPPERS = /^(?:[([（【`]+)|(?:[)\]）】`]+)$/g

/**
 * Decode a line location from the link's visible text (`LiveSystem.ts:196`).
 * The text must be one bare file name plus location whose name matches the
 * resolved target — this is a hint, not a second path source.
 */
export function fileLinkSelectionFromLabel(
  label: string | undefined,
  targetPath: string,
  caseSensitive: boolean,
): FileLinkSelection | undefined {
  if (label === undefined) return undefined
  const text = label.trim().replace(LABEL_WRAPPERS, '').trim()
  if (text.length === 0 || /\s/.test(text)) return undefined
  const { path, line, col, endLine } = splitFilePathLocation(decodeMarkdownLinkPath(text))
  if (line === undefined || line < 1) return undefined
  if (path.length === 0 || /[/\\]/.test(path)) return undefined
  if (!sameFileName(path, targetPath, caseSensitive)) return undefined
  return {
    line,
    col: col ?? 1,
    ...(endLine !== undefined ? { endLine } : {}),
  }
}

function sameFileName(labelPath: string, targetPath: string, caseSensitive: boolean): boolean {
  const a = baseName(labelPath)
  const b = baseName(targetPath.replace(/\\/g, '/'))
  return caseSensitive ? a === b : a.toLowerCase() === b.toLowerCase()
}

function baseName(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? path : path.slice(index + 1)
}

export interface FileUriLinkTarget {
  readonly path: string
  readonly line?: number
  readonly col?: number
  readonly endLine?: number
  readonly fragment?: string
}

/**
 * Split a `file://` href into the same shape {@link splitFilePathLocation}
 * produces for plain path links, so a `file:` link flows through the exact
 * same open pipeline (directory → folder window, markdown → preview, other →
 * editor resolver) instead of being force-fed to the editor resolver. `URI.parse`
 * already percent-decodes the path; a `:line:col` suffix rides on the fsPath.
 */
export function fileUriLinkTarget(href: string): FileUriLinkTarget | undefined {
  let uri: URI
  try {
    uri = URI.parse(href)
  } catch {
    return undefined
  }
  if (uri.scheme.toLowerCase() !== 'file') return undefined
  // 本机路径：仅处理 file: href，不涉及远端 scheme。
  const fsPath = uri.fsPath
  if (fsPath.length === 0) return undefined
  const { path, line, col, endLine } = splitFilePathLocation(fsPath)
  const fragment = stripLocationFragmentRef(uri.fragment, path)
  return {
    path,
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(fragment.length > 0 ? { fragment } : {}),
  }
}
