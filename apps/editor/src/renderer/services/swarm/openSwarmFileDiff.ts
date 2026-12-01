/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  openSwarmFileDiff — the one way to open a Swarm review file's diff, shared by
 *  the review detail editor and the Swarm Changes sidebar view. It owns the
 *  spreadsheet routing (byte probe → Excel webview / oversized CSV → Monaco text
 *  / oversized binary → notification), the immutable-both-sides tab reuse keyed on
 *  swarmDiffEditorId, and the perf phases. Callers only resolve WHICH two
 *  snapshots to compare; everything downstream of that decision lives here so the
 *  two entry points can never drift on tab identity or caching semantics.
 *--------------------------------------------------------------------------------------------*/

import {
  Severity,
  URI,
  localize,
  type ICommandService,
  type IEditorService,
  type IInstantiationService,
  type ILogger,
  type INotificationService,
} from '@universe-editor/platform'
import {
  SwarmCommands,
  type SwarmFileContentRequest,
  type SwarmFileContentResult,
  type SwarmReviewDetailDto,
  type SwarmReviewFileDto,
  type SwarmVersionDto,
} from '@universe-editor/extensions-common'
import {
  SwarmDiffEditorInput,
  swarmDiffEditorId,
  type SwarmDiffContext,
} from '../editor/SwarmDiffEditorInput.js'
import { recordPerfPhase, recordPerfPhaseAsync } from '../performance/perfPhases.js'
import type { OpenWebviewDiffPayload } from '../../actions/diffActions.js'
import type { OpenTarget } from '../editor/openTarget.js'
import { openFreshInputWithTarget, type OpenTargetServices } from '../editor/openWithTarget.js'

export interface SwarmComparisonSides {
  readonly leftChange: string | null
  readonly leftImmutable: boolean
  readonly rightChange: string | null
  readonly rightImmutable: boolean
}

export interface SwarmComparison extends SwarmComparisonSides {
  readonly rightRev: number | null
  readonly leftVersion: number
}

export interface SwarmSnapshot {
  readonly change: string
  readonly rev: number
  readonly immutable: boolean
}

export interface SwarmFileSides {
  readonly originalRevision: string | null
  readonly modifiedRevision: string | null
  readonly originalImmutable: boolean
  readonly modifiedImmutable: boolean
}

export interface SwarmPlannedFile {
  readonly file: SwarmReviewFileDto
  readonly sides: SwarmFileSides
}

export function snapshotFromVersion(
  version: SwarmVersionDto | null | undefined,
): SwarmSnapshot | null {
  if (!version) return null
  return {
    change: version.archiveChange ?? version.change,
    rev: version.version,
    immutable: version.archiveChange !== undefined,
  }
}

export function latestSwarmSnapshot(
  detail: SwarmReviewDetailDto | null | undefined,
): SwarmSnapshot | null {
  const versions = detail?.versions
  return versions && versions.length > 0 ? snapshotFromVersion(versions[versions.length - 1]) : null
}

export function latestSwarmComparison(snapshot: SwarmSnapshot): SwarmComparison {
  return {
    leftChange: null,
    leftVersion: 0,
    leftImmutable: false,
    rightChange: snapshot.change,
    rightRev: snapshot.rev,
    rightImmutable: snapshot.immutable,
  }
}

export function comparisonFromVersions(
  versions: readonly SwarmVersionDto[],
  selectedIdx: number | null,
  compareIdx: number | null,
): SwarmComparison | null {
  if (selectedIdx === null) return null
  const right = snapshotFromVersion(versions[selectedIdx])
  if (!right) return null
  if (compareIdx === null) return latestSwarmComparison(right)
  const left = snapshotFromVersion(versions[compareIdx])
  return {
    rightChange: right.change,
    rightRev: right.rev,
    rightImmutable: right.immutable,
    leftChange: left?.change ?? null,
    leftVersion: left?.rev ?? 0,
    leftImmutable: left?.immutable ?? false,
  }
}

export function swarmFileUri(path: string): URI {
  return URI.from({ scheme: 'swarm', path: `/${path}` })
}

export function swarmFileSides(
  file: SwarmReviewFileDto,
  comparison: SwarmComparisonSides,
): SwarmFileSides {
  const added = file.status.charAt(0) === 'A'
  const deleted = file.status.charAt(0) === 'D'
  const originalRevision = added
    ? null
    : comparison.leftChange === null
      ? file.baseRevision
        ? `#${file.baseRevision}`
        : null
      : `@=${comparison.leftChange}`
  const modifiedRevision = deleted
    ? null
    : comparison.rightChange
      ? `@=${comparison.rightChange}`
      : null
  return {
    originalRevision,
    modifiedRevision,
    originalImmutable: comparison.leftChange !== null && comparison.leftImmutable,
    modifiedImmutable: comparison.rightChange !== null && comparison.rightImmutable,
  }
}

/** Merge two Swarm version file lists; untouched sides fall back to `#<baseRevision>`. */
export function planSwarmComparisonFiles(
  leftFiles: readonly SwarmReviewFileDto[] | null,
  rightFiles: readonly SwarmReviewFileDto[],
  comparison: SwarmComparison,
): SwarmPlannedFile[] {
  if (comparison.leftChange === null || leftFiles === null) {
    return rightFiles.map((file) => ({ file, sides: swarmFileSides(file, comparison) }))
  }
  const leftByDepot = new Map(leftFiles.map((file) => [file.depotFile, file]))
  const rightByDepot = new Map(rightFiles.map((file) => [file.depotFile, file]))
  const planned: SwarmPlannedFile[] = []
  for (const depotFile of new Set([...leftByDepot.keys(), ...rightByDepot.keys()])) {
    const leftEntry = leftByDepot.get(depotFile)
    const rightEntry = rightByDepot.get(depotFile)
    const base = rightEntry ?? leftEntry
    if (!base) continue
    const depotSpec = base.baseRevision ? `#${base.baseRevision}` : null
    const sideSpec = (entry: SwarmReviewFileDto | undefined, change: string): string | null =>
      !entry ? depotSpec : entry.status.charAt(0) === 'D' ? null : `@=${change}`
    const originalRevision = sideSpec(leftEntry, comparison.leftChange)
    const modifiedRevision = sideSpec(rightEntry, comparison.rightChange ?? '')
    if (originalRevision === null && modifiedRevision === null) continue
    const status = originalRevision === null ? 'A' : modifiedRevision === null ? 'D' : 'M'
    planned.push({
      file: { ...base, status, path: rightEntry?.path ?? leftEntry?.path ?? base.path },
      sides: {
        originalRevision,
        modifiedRevision,
        originalImmutable: originalRevision?.startsWith('@=') === true && comparison.leftImmutable,
        modifiedImmutable: modifiedRevision?.startsWith('@=') === true && comparison.rightImmutable,
      },
    })
  }
  return planned
}

export async function swarmGetFileContent(
  commands: ICommandService,
  depotFile: string,
  revision: string | null,
  immutable: boolean,
  command: string = SwarmCommands.getFileContent,
  maxBytes?: number,
): Promise<SwarmFileContentResult> {
  if (!revision) return { content: '' }
  return (
    (await commands.executeCommand<SwarmFileContentResult>(command, {
      depotFile,
      revision,
      ...(immutable ? { immutable: true } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    } satisfies SwarmFileContentRequest)) ?? { content: '' }
  )
}

/** Custom-editor viewType of the bundled Excel viewer/diff (mirrors the local
 *  Perforce spreadsheet diff in the perforce extension's `client.ts`). */
const SPREADSHEET_VIEW_TYPE = 'universe.excel'
const SPREADSHEET_EXTS = ['.xlsx', '.xls', '.xlsm', '.csv']

/**
 * Upper bound (decoded bytes, larger side) for routing a spreadsheet into the
 * Excel webview diff. The viewer diffs with a whole-table LCS (O(rows²) dp
 * matrix) and renders every cell unvirtualized — on a multi-MB table that OOMs
 * the extension host (the panel then stays blank) and freezes the renderer for
 * ~10s on base64 re-encoding alone. Past the cap, a CSV falls back to the
 * Monaco text diff (it's plain text); binary workbooks get a notification.
 */
export const SPREADSHEET_DIFF_MAX_BYTES = 1024 * 1024

/** True when a path is a spreadsheet the Excel viewer should diff in a webview. */
export function isSpreadsheetPath(path: string): boolean {
  const lower = path.toLowerCase()
  return SPREADSHEET_EXTS.some((ext) => lower.endsWith(ext))
}

/** Decoded byte size of a base64 string (¾ of its length, ignoring padding). */
function base64DecodedBytes(base64: string): number {
  return Math.floor(base64.length * 0.75)
}

/** Decode a base64 payload as UTF-8 text (no spread — a multi-MB payload would
 *  blow the call stack, see diffActions' decoder). */
function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

export interface OpenSwarmFileDiffRequest {
  readonly reviewId: string
  readonly file: SwarmReviewFileDto
  /** The two p4 snapshots to compare (and the REV numbers shown in the tab). */
  readonly comparison: SwarmComparison
  /** Pre-resolved per-file print specs. The multi-file review passes these so a
   *  version-vs-version open prints exactly the revisions its row was diffed
   *  with (which swarmFileSides alone cannot derive without the left list). */
  readonly sides?: SwarmFileSides
  /** Light open into the preview slot without stealing focus (single click /
   *  Space). Defaults to a pinned, focus-taking open. */
  readonly preview?: boolean
  /** Ctrl+Enter / Alt+Enter: open the diff beside the current group or in an
   *  auxiliary window. Defaults to the active group. */
  readonly openTarget?: OpenTarget
}

export interface OpenSwarmFileDiffDeps {
  readonly commands: ICommandService
  readonly editorService: IEditorService
  readonly inst: IInstantiationService
  readonly logger: ILogger
  readonly notifications: INotificationService
  /** Surface a fetch/print failure in the caller's own error slot. */
  readonly onError: (message: string) => void
  /** Services needed for side / new-window opens. */
  readonly targets: OpenTargetServices
}

/**
 * Open a file's diff between the two given snapshots. Both sides are p4
 * snapshots at their version's backing change, so line numbers stay aligned with
 * Swarm's inline-comment coordinates.
 */
export async function openSwarmFileDiff(
  request: OpenSwarmFileDiffRequest,
  deps: OpenSwarmFileDiffDeps,
): Promise<void> {
  const { commands, editorService, inst, logger, notifications, onError, targets } = deps
  const { reviewId, file, comparison, preview = false, openTarget = 'default' } = request
  const { rightChange, rightRev, leftChange, leftVersion } = comparison
  const targeted = openTarget !== 'default'

  const added = file.status.charAt(0) === 'A'
  const deleted = file.status.charAt(0) === 'D'
  // Absent sides (add / delete) are already nulled by swarmFileSides. `#<rev>`
  // sides need no flag — the client caches concrete revisions unconditionally;
  // the flag matters for `@=<change>` archive shelves.
  const { originalRevision, modifiedRevision, originalImmutable, modifiedImmutable } =
    request.sides ?? swarmFileSides(file, comparison)

  const openOptions = preview ? { pinned: false, preserveFocus: true } : { pinned: true }

  // Spreadsheets can't be shown in a Monaco text diff — utf8-decoding the zip
  // bytes yields garbage and the diff looks empty. Route them to the Excel
  // webview over the two revisions' raw bytes (base64), mirroring the local
  // Perforce spreadsheet diff (client.ts `_openSpreadsheetChange`). We match by
  // extension + hardcode the viewType exactly as the local path does, rather
  // than gating on the editor resolver's `supportsDiff` — the custom editor
  // registers asynchronously and an older Excel extension may not declare the
  // flag, either of which would silently drop us back to the empty text diff.
  let spreadsheetText: { original: string; modified: string } | undefined
  if (isSpreadsheetPath(file.path)) {
    try {
      const getBytes = (
        revision: string | null,
        immutable: boolean,
      ): Promise<SwarmFileContentResult> =>
        swarmGetFileContent(
          commands,
          file.depotFile,
          revision,
          immutable,
          SwarmCommands.getFileContentBytes,
        )
      const [left, right] = await Promise.all([
        getBytes(originalRevision, originalImmutable),
        getBytes(modifiedRevision, modifiedImmutable),
      ])
      // A failed print comes back as empty bytes — never let it reach the
      // size-based routing below, where 0 bytes would read as a tiny file.
      const fetchError = left.error ?? right.error
      if (fetchError !== undefined) {
        logger.debug(`openFileDiff ${file.path}: byte probe failed, route=error (${fetchError})`)
        onError(fetchError)
        return
      }
      const largestSide = Math.max(
        base64DecodedBytes(left.content),
        base64DecodedBytes(right.content),
      )
      if (largestSide <= SPREADSHEET_DIFF_MAX_BYTES) {
        // info, not debug: the size-based routing decision is the first thing to
        // check when a diff opens in the wrong editor kind (e.g. a truncated p4
        // print flipping a >1MB csv back under the cap) — it must be in the log
        // file at the default level.
        logger.info(
          `openFileDiff ${file.path}: largestSide=${largestSide} cap=${SPREADSHEET_DIFF_MAX_BYTES}, route=webview`,
        )
        // Distinct left/right URIs carrying the backing-change pair keep the
        // diff tab's identity unique per comparison (WebviewDiffInput ids by
        // both URIs) — pending versions share a rev, so only the change
        // distinguishes them. The .xlsx path drives the tab icon. See
        // apps/editor/src/renderer/services/editor/CLAUDE.md.
        const sideUri = (side: 'l' | 'r', change: string | null): string =>
          URI.from({
            scheme: 'swarm',
            path: `/${reviewId}/${file.path}`,
            query: `${side}=${change ?? ''}`,
          }).toString()
        await commands.executeCommand('_workbench.openWebviewDiff', {
          viewType: SPREADSHEET_VIEW_TYPE,
          title: `${file.path.split('/').pop() ?? file.path} (Swarm)`,
          leftUri: sideUri('l', added ? null : leftChange),
          rightUri: sideUri('r', deleted ? null : rightChange),
          leftBase64: left.content,
          rightBase64: right.content,
          pinned: false,
          preserveFocus: preview,
          ...(targeted ? { openTarget } : {}),
        } satisfies OpenWebviewDiffPayload)
        return
      }
      if (!file.path.toLowerCase().endsWith('.csv')) {
        // A binary workbook past the cap has no readable fallback.
        logger.info(
          `openFileDiff ${file.path}: largestSide=${largestSide} cap=${SPREADSHEET_DIFF_MAX_BYTES}, route=too-large`,
        )
        notifications.notify({
          severity: Severity.Warning,
          message: localize(
            'swarm.diff.spreadsheetTooLarge',
            'This spreadsheet is too large to compare as a table ({0} MB).',
            { 0: (largestSide / (1024 * 1024)).toFixed(1) },
          ),
        })
        return
      }
      // Oversized CSV: decode the bytes already probed above and diff them as
      // text below — re-printing both sides via getFileContent would double
      // the p4 traffic for the largest files we handle.
      logger.info(
        `openFileDiff ${file.path}: largestSide=${largestSide} cap=${SPREADSHEET_DIFF_MAX_BYTES}, route=monaco-text`,
      )
      spreadsheetText = {
        original: added ? '' : decodeBase64Utf8(left.content),
        modified: deleted ? '' : decodeBase64Utf8(right.content),
      }
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : String(e))
      return
    }
  }

  const getContent = (
    revision: string | null,
    immutable: boolean,
  ): Promise<SwarmFileContentResult> =>
    recordPerfPhaseAsync('swarm.openFileDiff.fetchSide', () =>
      swarmGetFileContent(commands, file.depotFile, revision, immutable),
    )

  const context: SwarmDiffContext = {
    reviewId,
    depotFile: file.depotFile,
    displayPath: file.path,
    localPath: file.localPath,
    leftVersion: added ? null : leftVersion,
    rightVersion: deleted ? null : rightRev,
    leftChange: added ? null : leftChange,
    rightChange: deleted ? null : rightChange,
  }
  // Both sides immutable (archive shelves / depot base / absent) → the diff
  // can never change, so a reopen of an already-open tab skips the p4 fetch
  // entirely. A pending (re-shelvable) side keeps the refetch-and-refresh
  // semantics. openEditors mirrors the active group — the same scope
  // EditorService.openEditor dedupes in.
  const bothImmutable =
    (added || leftChange === null || originalImmutable) && (deleted || modifiedImmutable)
  // A targeted open must land in a different group/window; reusing the active
  // group's tab would just focus it in place.
  if (bothImmutable && !targeted) {
    const existing = editorService.openEditors
      .get()
      .find((e) => e.id === swarmDiffEditorId(context))
    if (existing) {
      recordPerfPhase('swarm.openFileDiff.reuse', () => {})
      editorService.openEditor(existing, openOptions)
      return
    }
  }
  try {
    await recordPerfPhaseAsync('swarm.openFileDiff.total', async () => {
      // A file added by this review has no left side. Show its latest content
      // alone (read-only one-pane snapshot) instead of a blank-left diff.
      if (added && !isSpreadsheetPath(file.path)) {
        const right = await getContent(modifiedRevision, modifiedImmutable)
        if (right.error !== undefined) {
          logger.debug(`openFileDiff ${file.path}: fetch failed, route=error (${right.error})`)
          onError(right.error)
          return
        }
        await commands.executeCommand('_workbench.openTextSnapshot', {
          title: `${file.path.split('/').pop() ?? file.path} (Swarm)`,
          content: right.content,
          fileName: file.path,
          key: `swarm:${reviewId}:${file.depotFile}:${rightChange ?? ''}:${rightRev ?? ''}`,
          pinned: !preview,
          preserveFocus: preview,
          ...(targeted ? { openTarget } : {}),
        })
        return
      }
      let original: string
      let modified: string
      if (spreadsheetText) {
        ;({ original, modified } = spreadsheetText)
      } else {
        const [left, right] = await recordPerfPhaseAsync('swarm.openFileDiff.fetch', () =>
          Promise.all([
            getContent(originalRevision, originalImmutable),
            getContent(modifiedRevision, modifiedImmutable),
          ]),
        )
        const fetchError = left.error ?? right.error
        if (fetchError !== undefined) {
          logger.debug(`openFileDiff ${file.path}: fetch failed, route=error (${fetchError})`)
          onError(fetchError)
          return
        }
        original = left.content
        modified = right.content
      }
      const input = inst.createInstance(SwarmDiffEditorInput, context, original, modified)
      if (targeted) {
        const result = await openFreshInputWithTarget(targets, input, openTarget, {
          pinned: !preview,
          preserveFocus: preview,
        })
        if (result.handled) return
        // The targeted open left the fresh input untouched, so it can still
        // serve the default open below — disposing it here would hand the
        // editor service a disposed input.
      }
      await editorService.openEditor(input, openOptions)
    })
  } catch (e: unknown) {
    onError(e instanceof Error ? e.message : String(e))
  }
}
