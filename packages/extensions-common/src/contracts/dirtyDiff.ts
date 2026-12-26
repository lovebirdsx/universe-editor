/**
 * Dirty-diff & review change-content wire contracts, shared by the renderer and
 * SCM extensions. Command ids are provider-scoped (`git.getHeadContent`, …).
 */

/** Hard cap on either side of a review diff, in UTF-8 bytes. */
export const MAX_REVIEW_CONTENT_BYTES = 2 * 1024 * 1024

export type ChangeContentResult =
  | { readonly kind: 'text'; readonly baseline: string; readonly current: string }
  | { readonly kind: 'binary' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'unavailable'; readonly reason?: string }

export type ChangeSideContent =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'binary' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'unavailable'; readonly reason?: string }

function exceedsUtf8Bytes(text: string, maxBytes: number): boolean {
  if (text.length * 3 <= maxBytes) return false
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c < 0x80) bytes += 1
    else if (c < 0x800) bytes += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i++
    } else bytes += 3
    if (bytes > maxBytes) return true
  }
  return false
}

export function isBinaryBytes(bytes: Uint8Array, sampleSize = 8192): boolean {
  const limit = Math.min(bytes.length, sampleSize)
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true
  }
  return false
}

export function classifyUtf8Bytes(
  bytes: Uint8Array,
  maxBytes = MAX_REVIEW_CONTENT_BYTES,
):
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary' }
  | { readonly kind: 'too-large' } {
  if (bytes.byteLength > maxBytes) return { kind: 'too-large' }
  if (isBinaryBytes(bytes)) return { kind: 'binary' }
  return { kind: 'text', text: new TextDecoder('utf-8', { fatal: false }).decode(bytes) }
}

export function classifyChangeText(
  text: string,
  maxBytes = MAX_REVIEW_CONTENT_BYTES,
):
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary' }
  | { readonly kind: 'too-large' } {
  if (exceedsUtf8Bytes(text, maxBytes)) return { kind: 'too-large' }
  if (text.slice(0, 8192).includes('\u0000')) return { kind: 'binary' }
  return { kind: 'text', text }
}

export function classifyChangeTextPair(
  baseline: string | undefined,
  current: string | undefined,
  maxBytes = MAX_REVIEW_CONTENT_BYTES,
): ChangeContentResult {
  if (baseline === undefined && current === undefined) return { kind: 'unavailable' }
  return mergeChangeContentSides(
    baseline === undefined ? { kind: 'missing' } : classifyChangeText(baseline, maxBytes),
    current === undefined ? { kind: 'missing' } : classifyChangeText(current, maxBytes),
  )
}

export function mergeChangeContentSides(
  baseline: ChangeSideContent,
  current: ChangeSideContent,
): ChangeContentResult {
  if (baseline.kind === 'too-large' || current.kind === 'too-large') return { kind: 'too-large' }
  if (baseline.kind === 'binary' || current.kind === 'binary') return { kind: 'binary' }
  if (baseline.kind === 'unavailable' || current.kind === 'unavailable') {
    const reason =
      (baseline.kind === 'unavailable' ? baseline.reason : undefined) ??
      (current.kind === 'unavailable' ? current.reason : undefined)
    return reason === undefined ? { kind: 'unavailable' } : { kind: 'unavailable', reason }
  }
  if (baseline.kind === 'missing' && current.kind === 'missing') return { kind: 'unavailable' }
  return {
    kind: 'text',
    baseline: baseline.kind === 'text' ? baseline.text : '',
    current: current.kind === 'text' ? current.text : '',
  }
}

/** Command-id suffixes each SCM provider contributes, joined to its provider id. */
export const DirtyDiffCapabilities = {
  getHeadContent: 'getHeadContent',
  /**
   * Read the file's content at the provider's active baseline commit. Args:
   * `(fsPath)`; returns the text, or `null` when the file does not exist at the
   * baseline (e.g. a newly added file). Kept separate from `getHeadContent` so
   * other consumers of HEAD content (Session Changes) are unaffected.
   */
  getBaselineContent: 'getBaselineContent',
  /**
   * Stage a single change hunk. Args: `(fsPath, startLine, endLine)` — the 1-based
   * current-document line range of the dirty-diff region to stage. Returns whether
   * anything was staged. Providers without a staging area (e.g. Perforce) simply
   * don't register it, and the host hides the Stage affordance.
   */
  stageChange: 'stageChange',
  /** Open the file's changes as a diff editor. Args: `(fsPath?, options?)`. */
  openChange: 'openChange',
  /**
   * Filter a batch of paths down to those the SCM ignores (gitignore & friends).
   * Args: `(fsPaths: string[])`; returns the ignored subset, each element identical
   * to the input string it came from. Paths outside any repo report as not
   * ignored. The session diff's fs-watch fallback uses this to drop noise like
   * `.eslintcache` that would otherwise surface as a spurious "created" row.
   */
  checkIgnore: 'checkIgnore',
  /**
   * Filter a batch of paths down to those with working-tree changes the provider
   * does NOT already publish through its resource groups. Args:
   * `(fsPaths: string[])`; returns one {@link WorkingTreeChangeDto} per changed
   * path, each `path` identical to the input string it came from.
   *
   * This exists because a provider's resource groups can be an incomplete picture
   * of the disk: Perforce only knows about files you explicitly opened, and its
   * `reconcile` discovery of everything else is a server round-trip too costly to
   * run eagerly. Providers whose groups already are the disk truth (git) don't
   * register it, and the host falls back to publishing nothing.
   */
  checkWorkingTree: 'checkWorkingTree',
  /**
   * Filter a batch of paths down to those whose have revision is behind the
   * depot head (the server has newer revisions). Args: `(fsPaths: string[])`;
   * returns the behind subset, each element identical to the input string it
   * came from. Providers that cannot cheaply answer (git already decorates
   * fetch/push) don't register it, and the host falls back to publishing
   * nothing. Perforce registers it; the renderer uses it to probe visible rows
   * on demand, while the provider pushes the actual ↓ decoration through
   * setSupplementaryDecorations.
   */
  checkBehind: 'checkBehind',
  /** Read both diff sides of one SCM group resource for multi-file review. */
  getChangeContent: 'getChangeContent',
} as const

export interface ScmChangeContentRequest {
  readonly groupId: string
  readonly resourceUri: string
  readonly rootUri?: string
}

export type ScmChangeContentResult = ChangeContentResult

/**
 * One changed path from {@link DirtyDiffCapabilities.checkWorkingTree}, carrying
 * the same presentation fields a resource state would — so the row looks
 * identical whether the status arrived on demand or through a resource group.
 */
export interface WorkingTreeChangeDto {
  /** Local path, byte-identical to the input string it was resolved from. */
  readonly path: string
  /** Single status letter for the row badge. */
  readonly letter: string
  readonly color: string
  readonly tooltip?: string
  readonly strikeThrough?: boolean
}

/** Build a provider-scoped dirty-diff command id, e.g. `('git','getHeadContent')
 *  → 'git.getHeadContent'`. */
export function dirtyDiffCommandId(
  providerId: string,
  capability: keyof typeof DirtyDiffCapabilities,
): string {
  return `${providerId}.${DirtyDiffCapabilities[capability]}`
}
