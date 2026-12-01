/*---------------------------------------------------------------------------------------------
 *  Swarm file-content revision math, shared by the single-file diff opener
 *  (openSwarmFileDiff), the Swarm Changes sidebar and the multi-file review
 *  data source, so they can never disagree on which p4 revision each side
 *  prints. All sides are p4 snapshots at a version's backing change: an added
 *  file has no left side, a deleted file has no right side, and the depot base
 *  is addressed as `#<rev>` while a shelf is `@=<change>`.
 *--------------------------------------------------------------------------------------------*/

import { URI, type ICommandService } from '@universe-editor/platform'
import {
  SwarmCommands,
  type SwarmFileContentRequest,
  type SwarmFileContentResult,
  type SwarmReviewDetailDto,
  type SwarmReviewFileDto,
} from '@universe-editor/extensions-common'

export interface SwarmComparisonSides {
  readonly leftChange: string | null
  readonly leftImmutable: boolean
  readonly rightChange: string | null
  readonly rightImmutable: boolean
}

/** The two p4 snapshots a review compares plus the REV numbers shown in the
 *  diff tab. `leftChange === null` means the depot base (`leftVersion` 0). */
export interface SwarmComparison extends SwarmComparisonSides {
  /** Right side REV number for display + comment anchoring; null = absent. */
  readonly rightRev: number | null
  /** Left side REV number; 0 = the depot base. */
  readonly leftVersion: number
}

export interface SwarmSnapshot {
  readonly change: string
  readonly rev: number
  readonly immutable: boolean
}

/** The latest version's backing snapshot: the immutable archive shelf when the
 *  version has one, else the (re-shelvable) pending changelist. Never the rev —
 *  pending re-shelves all report the same rev. */
export function latestSwarmSnapshot(
  detail: SwarmReviewDetailDto | null | undefined,
): SwarmSnapshot | null {
  const versions = detail?.versions
  if (!versions || versions.length === 0) return null
  const latest = versions[versions.length - 1]
  if (!latest) return null
  return {
    change: latest.archiveChange ?? latest.change,
    rev: latest.version,
    immutable: latest.archiveChange !== undefined,
  }
}

/** The Swarm Changes sidebar's default comparison: latest version vs depot base. */
export function latestSwarmComparison(snapshot: SwarmSnapshot): SwarmComparison {
  return {
    rightChange: snapshot.change,
    rightRev: snapshot.rev,
    rightImmutable: snapshot.immutable,
    leftChange: null,
    leftVersion: 0,
    leftImmutable: false,
  }
}

/** A `swarm:` URI over the display path — FileIcon only needs the name for
 *  language + icon resolution, and the depot file has no workspace URI. */
export function swarmFileUri(path: string): URI {
  return URI.from({ scheme: 'swarm', path: `/${path}` })
}

export interface SwarmFileSides {
  /** Left (original) side revision, or null when the file is added. */
  readonly originalRevision: string | null
  /** Right (modified) side revision, or null when the file is deleted. */
  readonly modifiedRevision: string | null
  readonly originalImmutable: boolean
  readonly modifiedImmutable: boolean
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
  // `#<rev>` sides are always concrete, so only `@=<change>` shelves need the
  // immutable flag (pending shelves can be re-shelved in place).
  const originalImmutable = comparison.leftChange !== null && comparison.leftImmutable
  const modifiedImmutable = comparison.rightChange !== null && comparison.rightImmutable
  return { originalRevision, modifiedRevision, originalImmutable, modifiedImmutable }
}

/** One file in a comparison: effective status letter plus both resolved print specs. */
export interface SwarmPlannedFile {
  readonly file: SwarmReviewFileDto
  readonly sides: SwarmFileSides
}

/**
 * Merge both versions' file lists into one comparison plan. `describeVersion`
 * reports status relative to the depot, so reading the right list alone drops
 * files only the left version touched and misreads a file added in both as a
 * pure add. A side a version didn't touch reads the depot base (`#<baseRev>`,
 * absent for a depot-side add). `leftFiles` is null for the depot-base case.
 */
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
  const depotFiles = [...new Set([...leftByDepot.keys(), ...rightByDepot.keys()])]

  const planned: SwarmPlannedFile[] = []
  for (const depotFile of depotFiles) {
    const leftEntry = leftByDepot.get(depotFile)
    const rightEntry = rightByDepot.get(depotFile)
    const base = rightEntry ?? leftEntry
    if (!base) continue
    const baseRev = base.baseRevision
    // No recorded base revision means the depot never had the file (pure add).
    const depotSpec = baseRev ? `#${baseRev}` : null

    const sideSpec = (entry: SwarmReviewFileDto | undefined, change: string): string | null => {
      if (!entry) return depotSpec
      return entry.status.charAt(0) === 'D' ? null : `@=${change}`
    }
    const originalRevision = sideSpec(leftEntry, comparison.leftChange)
    const modifiedRevision = sideSpec(rightEntry, comparison.rightChange ?? '')
    if (originalRevision === null && modifiedRevision === null) continue

    const letter = originalRevision === null ? 'A' : modifiedRevision === null ? 'D' : 'M'
    const file: SwarmReviewFileDto = {
      ...base,
      status: letter,
      path: rightEntry?.path ?? leftEntry?.path ?? base.path,
    }
    planned.push({
      file,
      sides: {
        originalRevision,
        modifiedRevision,
        // Shelf specs can be re-shelved in place; concrete `#<rev>` never can.
        originalImmutable: originalRevision?.startsWith('@=') === true && comparison.leftImmutable,
        modifiedImmutable: modifiedRevision?.startsWith('@=') === true && comparison.rightImmutable,
      },
    })
  }
  return planned
}

/**
 * Print one side of a file at a p4 revision. A null revision (the absent side of
 * an add / delete) resolves to empty content. A failed print comes back as
 * `{ content: '', error }` so callers never mistake it for an empty file.
 */
export async function swarmGetFileContent(
  commands: ICommandService,
  depotFile: string,
  revision: string | null,
  immutable: boolean,
  command: string = SwarmCommands.getFileContent,
): Promise<SwarmFileContentResult> {
  if (!revision) return { content: '' }
  return (
    (await commands.executeCommand<SwarmFileContentResult>(command, {
      depotFile,
      revision,
      ...(immutable ? { immutable: true } : {}),
    } satisfies SwarmFileContentRequest)) ?? { content: '' }
  )
}
