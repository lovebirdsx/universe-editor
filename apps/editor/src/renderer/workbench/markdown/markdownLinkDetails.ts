import {
  localize,
  type IFileService,
  type IUriIdentityService,
  type URI,
} from '@universe-editor/platform'
import {
  inlineToText,
  isAnchorHref,
  parseMarkdown,
  slugifyHeading,
  type MdInline,
  type MdNode,
} from '../../services/acp/markdownRenderer.js'
import { baseName, shortenMiddle, webLinkDetails } from '../linkDetails/linkDetailsFormat.js'
import type { LinkDetails } from '../linkDetails/types.js'
import { findMarkdownAnchor } from './markdownAnchors.js'
import {
  readMarkdownLinkContextTarget,
  type MarkdownLinkContextTarget,
} from './linkContextMenu/markdownLinkContext.js'
import {
  fileLinkSelectionFromFragment,
  fileLinkSelectionFromLabel,
  markdownLinkCandidates,
} from './markdownLinkResolve.js'
import { isImagePath } from '../../contributions/markdownPasteLinks.js'
import type { CommitResolution } from '../../services/gitGraph/resolveCommitReference.js'

export interface MarkdownLinkDetailsContext {
  readonly root: HTMLElement
  readonly baseUri: URI | undefined
  readonly workspaceRoot: URI | undefined
  readonly fileService: IFileService | undefined
  readonly uriIdentity: IUriIdentityService | undefined
  readonly home: string | undefined
  readonly resolveHome: () => Promise<string | undefined>
  readonly hasLinkHandler: boolean
  readonly docLinks: boolean
  readonly streaming: boolean
  readonly describeLink: ((href: string) => LinkDetails | undefined) | undefined
  readonly resolveCommit?: ((text: string) => Promise<CommitResolution>) | undefined
}

export function describeMarkdownLink(
  anchor: HTMLAnchorElement,
  context: MarkdownLinkDetailsContext,
): LinkDetails | undefined {
  const details = describeMarkdownLinkBase(anchor, context)
  if (!details || details.description !== undefined) return details
  const authored = anchor.getAttribute('data-link-description')?.trim()
  if (
    authored === undefined ||
    authored.length === 0 ||
    authored === details.title ||
    authored === anchor.textContent?.trim()
  ) {
    return details
  }
  return { ...details, description: authored }
}

function describeMarkdownLinkBase(
  anchor: HTMLAnchorElement,
  context: MarkdownLinkDetailsContext,
): LinkDetails | undefined {
  const target = readMarkdownLinkContextTarget(anchor)
  if (!target) return undefined
  const href = target.href
  if (target.kind === 'commit') {
    return {
      kind: 'commit',
      title: href,
      location: localize('linkDetails.gitCommit', 'Git commit'),
    }
  }
  if (target.kind === 'symbol') {
    const label = anchor.textContent?.trim() || href
    return {
      kind: 'symbol',
      title: label,
      location: localize('linkDetails.workspaceSymbol', 'Workspace symbol'),
    }
  }
  if (target.kind === 'anchor') return describeAnchor(target, href, context)

  const external = /^https?:/i.test(href)
  if (!isAnchorHref(href)) {
    const custom = context.describeLink?.(href)
    if (custom) return custom
  }
  if (external) {
    const web = webLinkDetails(href)
    return { kind: 'web', title: web.title, location: web.location }
  }
  if (context.hasLinkHandler) return describeHandledHref(href)
  if (target.kind === 'file') {
    if (context.docLinks && isRelativeMarkdownLink(href)) return describeDocLink(target)
    return describeFileBase(target)
  }
  return describeOtherHref(href)
}

function describeAnchor(
  target: Extract<MarkdownLinkContextTarget, { kind: 'anchor' }>,
  href: string,
  context: MarkdownLinkDetailsContext,
): LinkDetails {
  const found = findMarkdownAnchor(context.root, href)
  if (!found) {
    const base: LinkDetails = {
      kind: 'heading',
      title: anchorLabel(href),
      location: localize('linkDetails.thisDocument', 'This document'),
    }
    return context.streaming
      ? base
      : {
          ...base,
          status: {
            severity: 'warning',
            text: localize('linkDetails.anchorMissing', 'This document has no such heading'),
          },
        }
  }
  const heading = found.textContent?.trim() || anchorLabel(href)
  const rawLine = found.getAttribute('data-line')
  const line = rawLine === null ? Number.NaN : Number(rawLine)
  const location = Number.isFinite(line)
    ? localize('linkDetails.thisDocumentLine', 'This document · line {0}', { 0: line + 1 })
    : localize('linkDetails.thisDocument', 'This document')
  return { kind: 'heading', title: heading, location }
}

function anchorLabel(href: string): string {
  const raw = href.startsWith('#') ? href.slice(1) : href
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function describeDocLink(
  target: Extract<MarkdownLinkContextTarget, { kind: 'file' }>,
): LinkDetails {
  const title = target.fragment
    ? anchorLabel(target.fragment)
    : baseName(target.path ?? target.href).replace(/\.(?:md|markdown|mdx)$/i, '')
  return {
    kind: 'doc',
    title: title || localize('linkDetails.document', 'Document'),
    location: shortenMiddle(target.href),
  }
}

function describeFileBase(
  target: Extract<MarkdownLinkContextTarget, { kind: 'file' }>,
): LinkDetails {
  const path = target.path ?? target.href
  const title = baseName(path) || shortenMiddle(path)
  const location = fileLocation(path, target.line, target.col, target.fragment)
  return { kind: 'file', title, location }
}

function fileLocation(
  path: string,
  line: number | undefined,
  col: number | undefined,
  fragment: string | undefined,
): string {
  if (line !== undefined) {
    const position =
      col !== undefined && col > 1
        ? localize('linkDetails.lineColumn', 'Line {0}, column {1}', { 0: line, 1: col })
        : localize('linkDetails.line', 'Line {0}', { 0: line })
    return `${shortenMiddle(path)} · ${position}`
  }
  if (fragment !== undefined && fragment.length > 0) {
    return `${shortenMiddle(path)} · #${fragment}`
  }
  return shortenMiddle(path)
}

function describeHandledHref(href: string): LinkDetails {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1]?.toLowerCase()
  if (scheme === 'doc') {
    return {
      kind: 'doc',
      title: localize('linkDetails.document', 'Document'),
      location: shortenMiddle(href.slice(href.indexOf(':') + 1)),
    }
  }
  if (scheme === 'command') {
    return {
      kind: 'action',
      title: localize('linkDetails.command', 'Command'),
      location: shortenMiddle(href.slice(href.indexOf(':') + 1)),
    }
  }
  return describeOtherHref(href)
}

function describeOtherHref(href: string): LinkDetails {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1]
  return {
    kind: scheme?.toLowerCase() === 'doc' ? 'doc' : 'other',
    title: shortenMiddle(href),
  }
}

export async function resolveMarkdownLink(
  anchor: HTMLAnchorElement,
  context: MarkdownLinkDetailsContext,
  signal: AbortSignal,
): Promise<LinkDetails | undefined> {
  const target = readMarkdownLinkContextTarget(anchor)
  if (!target) return undefined
  if (target.kind === 'commit') return resolveCommitLink(target, context, signal)
  if (target.kind !== 'file') return undefined
  if (context.docLinks && isRelativeMarkdownLink(target.href)) return undefined
  if (!target.path || !context.fileService) return undefined
  if (signal.aborted) return undefined

  const home = context.home ?? (await context.resolveHome())
  if (signal.aborted) return undefined
  const candidates = markdownLinkCandidates(
    target.path,
    context.baseUri,
    context.workspaceRoot,
    home,
  )
  let uri: URI | undefined
  for (const candidate of candidates) {
    if (signal.aborted) return undefined
    if (await context.fileService.exists(candidate)) {
      uri = candidate
      break
    }
  }
  if (!uri) return undefined

  const display = displayUri(uri, context.workspaceRoot, context.uriIdentity)
  const markdownTarget = isMarkdownUri(uri)
  const synthesized =
    target.line === undefined && !markdownTarget && !isImagePath(uri.path)
      ? (fileLinkSelectionFromFragment(target.fragment) ??
        fileLinkSelectionFromLabel(
          anchor.textContent?.trim(),
          uri.path,
          context.uriIdentity?.isCaseSensitive(uri) ?? true,
        ))
      : undefined
  const effectiveLine = target.line ?? synthesized?.line
  const effectiveCol = target.line !== undefined ? target.col : synthesized?.col
  if (effectiveLine !== undefined) {
    return {
      kind: 'file',
      title: baseName(uri.path) || baseName(target.path),
      location: fileLocation(display, effectiveLine, effectiveCol, undefined),
    }
  }
  if (target.fragment !== undefined && markdownTarget) {
    const heading = await findMarkdownHeading(uri, target.fragment, context.fileService, signal)
    if (signal.aborted) return undefined
    if (heading.status === 'found') {
      const location =
        heading.line === undefined
          ? display
          : localize('linkDetails.fileLine', '{0} · line {1}', { 0: display, 1: heading.line })
      return { kind: 'file', title: heading.text, location }
    }
    if (heading.status === 'missing') {
      return {
        kind: 'file',
        title: baseName(uri.path) || baseName(target.path),
        location: `${display} · #${target.fragment}`,
        status: {
          severity: 'warning',
          text: localize('linkDetails.headingMissing', 'This file has no such heading'),
        },
      }
    }
  }
  return {
    kind: 'file',
    title: baseName(uri.path) || baseName(target.path),
    location:
      target.fragment !== undefined && target.fragment.length > 0
        ? `${display} · #${target.fragment}`
        : display,
  }
}

async function resolveCommitLink(
  target: Extract<MarkdownLinkContextTarget, { kind: 'commit' }>,
  context: MarkdownLinkDetailsContext,
  signal: AbortSignal,
): Promise<LinkDetails | undefined> {
  const resolveCommit = context.resolveCommit
  if (!resolveCommit || signal.aborted) return undefined
  const resolution = await resolveCommit(target.href)
  if (signal.aborted) return undefined
  const base: LinkDetails = {
    kind: 'commit',
    title: target.href,
    location: localize('linkDetails.gitCommit', 'Git commit'),
  }
  if (resolution.status === 'ok') {
    const short = resolution.hash.slice(0, 7)
    const date = resolution.date > 0 ? new Date(resolution.date * 1000).toLocaleString() : undefined
    const location = [short, resolution.author, date].filter((p) => p && p.length > 0).join(' · ')
    return {
      kind: 'commit',
      title: resolution.message || short,
      location,
    }
  }
  const statusText =
    resolution.status === 'ambiguous'
      ? localize('linkDetails.commitAmbiguous', 'This hash matches multiple commits')
      : resolution.status === 'noRepo'
        ? localize('linkDetails.commitNoRepo', 'No Git repository is open')
        : localize('linkDetails.commitMissing', 'No commit found with this hash')
  return { ...base, status: { severity: 'warning', text: statusText } }
}

function isRelativeMarkdownLink(href: string): boolean {
  return /^\.\.?\//.test(href) && /\.md(#[^#]*)?$/.test(href)
}

function displayUri(
  uri: URI,
  workspaceRoot: URI | undefined,
  identity: IUriIdentityService | undefined,
): string {
  if (identity && workspaceRoot) {
    const relative = identity.relativePath(workspaceRoot, uri)
    if (relative !== null && relative.length > 0) return relative
  }
  return uri.scheme === 'file' ? uri.fsPath : uri.path
}

function isMarkdownUri(uri: URI): boolean {
  const path = uri.path.toLowerCase()
  return path.endsWith('.md') || path.endsWith('.markdown') || path.endsWith('.mdx')
}

type HeadingLookup =
  | { readonly status: 'found'; readonly text: string; readonly line: number | undefined }
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' }

async function findMarkdownHeading(
  uri: URI,
  fragment: string,
  fileService: IFileService,
  signal: AbortSignal,
): Promise<HeadingLookup> {
  let text: string
  try {
    text = await fileService.readFileText(uri)
  } catch {
    return { status: 'unreadable' }
  }
  if (signal.aborted) return { status: 'unreadable' }
  const raw = decodeFragment(fragment)
  const slug = slugifyHeading(raw)
  const found = findAstAnchor(parseMarkdown(text), raw, slug)
  return found === undefined ? { status: 'missing' } : { status: 'found', ...found }
}

type AstAnchor = { readonly text: string; readonly line: number | undefined }

function findAstAnchor(nodes: readonly MdNode[], raw: string, slug: string): AstAnchor | undefined {
  for (const node of nodes) {
    switch (node.type) {
      case 'heading': {
        const found = matchHeading(node.children, raw, slug, node.line)
        if (found !== undefined) return found
        break
      }
      case 'paragraph': {
        const found = findInlineAnchor(node.children, raw, slug, node.line)
        if (found !== undefined) return found
        break
      }
      case 'list':
        for (const item of node.items) {
          const found =
            findInlineAnchor(item.inline, raw, slug, node.line) ??
            (item.children ? findAstAnchor(item.children, raw, slug) : undefined)
          if (found !== undefined) return found
        }
        break
      case 'blockquote': {
        const found = findAstAnchor(node.children, raw, slug)
        if (found !== undefined) return found
        break
      }
      case 'table': {
        for (const cell of [...node.header, ...node.rows.flat()]) {
          const found = findInlineAnchor(cell, raw, slug, node.line)
          if (found !== undefined) return found
        }
        break
      }
      default:
        break
    }
  }
  return undefined
}

function matchHeading(
  children: readonly MdInline[],
  raw: string,
  slug: string,
  line: number | undefined,
): AstAnchor | undefined {
  const title = inlineToText(children).trim()
  if (title.length === 0) return undefined
  const headingSlug = slugifyHeading(title)
  if (headingSlug !== raw && headingSlug !== slug) return undefined
  return { text: title, line: line === undefined ? undefined : line + 1 }
}

function findInlineAnchor(
  nodes: readonly MdInline[],
  raw: string,
  slug: string,
  line: number | undefined,
): AstAnchor | undefined {
  for (const node of nodes) {
    if (node.type === 'anchor') {
      if (node.id === raw || node.id === slug) {
        return { text: node.id, line: line === undefined ? undefined : line + 1 }
      }
      continue
    }
    if (
      node.type === 'bold' ||
      node.type === 'italic' ||
      node.type === 'strike' ||
      node.type === 'link'
    ) {
      const found = findInlineAnchor(node.children, raw, slug, line)
      if (found !== undefined) return found
    }
  }
  return undefined
}

function decodeFragment(fragment: string): string {
  const raw = fragment.startsWith('#') ? fragment.slice(1) : fragment
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
