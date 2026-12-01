/*---------------------------------------------------------------------------------------------
 *  Types for the multi-file changes review editor (session / SCM / commit /
 *  Swarm changes). The review target is defined next to the EditorInput so the
 *  editor identity stays in the services/editor layer; workbench code imports
 *  it from there.
 *--------------------------------------------------------------------------------------------*/

import type { URI } from '@universe-editor/platform'
import type {
  CommitChangesFileEntry,
  ISourceControlResourceStateDto,
  ShowCommitChangesPayload,
  SwarmReviewFileDto,
} from '@universe-editor/extensions-common'
import type { SessionFileChange } from '../../services/acp/session/sessionChangeTracker.js'
import type { SwarmComparison, SwarmFileSides } from '../../services/swarm/swarmFileContent.js'
import type { DiffLineKind } from '../agents/lineDiff.js'

export type { ChangesReviewTarget } from '../../services/editor/ChangesReviewEditorInput.js'

export type ReviewStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'conflicted'
  | 'untracked'

export type ReviewBadge = 'inferred' | 'degraded' | 'baseline-unavailable'

export type ReviewFileState = 'loading' | 'ready' | 'binary' | 'too-large' | 'error' | 'unavailable'

export interface ReviewStats {
  readonly additions: number
  readonly deletions: number
}

export interface ReviewLine {
  readonly kind: DiffLineKind
  readonly text: string
  readonly oldLine: number | undefined
  readonly newLine: number | undefined
}

export type ReviewSegment =
  | { readonly kind: 'lines'; readonly lines: readonly ReviewLine[] }
  | {
      readonly kind: 'gap'
      readonly id: string
      readonly hiddenCount: number
      readonly lines: readonly ReviewLine[]
    }

export interface ReviewDiff {
  readonly segments: readonly ReviewSegment[]
  readonly stats: ReviewStats
  readonly unchanged: boolean
}

export type ReviewDiffTarget =
  | { readonly kind: 'session'; readonly change: SessionFileChange }
  | {
      readonly kind: 'scm'
      readonly resource: ISourceControlResourceStateDto
      readonly providerId: string
      readonly groupId: string
    }
  | {
      readonly kind: 'commit'
      readonly entry: CommitChangesFileEntry
      readonly payload: ShowCommitChangesPayload
    }
  | {
      readonly kind: 'swarm'
      readonly reviewId: string
      readonly file: SwarmReviewFileDto
      readonly comparison: SwarmComparison
      /** Both sides' print specs, resolved against each other so the single-file
       *  opener prints exactly the revisions this row was diffed with. */
      readonly sides: SwarmFileSides
    }

export interface ReviewFile {
  /** Identity across refreshes (path comparison key). */
  readonly key: string
  /** Host path, used for tooltips and opening the single-file diff. */
  readonly path: string
  /** Workspace-relative path when available, else the host path. */
  readonly displayPath: string
  readonly dir: string
  readonly uri: URI
  readonly status: ReviewStatus
  readonly badges: readonly ReviewBadge[]
  readonly state: ReviewFileState
  /** Human-readable reason for a non-ready state (error, too-large, unavailable). */
  readonly detail: string | undefined
  readonly baseline: string
  readonly current: string
  /** undefined while deferred / not yet computed. */
  readonly diff: ReviewDiff | undefined
  readonly refreshing: boolean
  /** Bumped whenever the underlying texts change, so per-file gap state resets. */
  readonly revision: number
  readonly target: ReviewDiffTarget
}
