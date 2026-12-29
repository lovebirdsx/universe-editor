/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  graphFollow — silent follow of a graph selection into the Commit Changes
 *  sidebar view, shared by the git and perforce graph editors. A programmatic
 *  reveal (Open in Graph from blame / timeline / the Commit Changes toolbar)
 *  pushes the revealed commit's changes into the view with `silent: true` —
 *  the content tracks the graph without opening the SCM container, expanding
 *  the view or moving focus. Deliberate row clicks keep the non-silent bridge.
 *--------------------------------------------------------------------------------------------*/

import type { ShowCommitChangesPayload } from '@universe-editor/extensions-common'
import {
  isPendingActivityCancelled,
  type IPendingActivityService,
  type PendingActivitySpec,
} from '../../../services/pending/pendingActivityService.js'
import { commitChangesViewState } from './viewState.js'

/** Gate for the follow: only sync when the view already shows something (the
 *  cheap stand-in for "the user is engaged with this view" — precise view
 *  visibility isn't worth the plumbing) and isn't already showing this exact
 *  ref, so re-selecting the same commit never refetches. */
export function shouldFollowGraphSelection(providerId: string, commitRef: string): boolean {
  if (!commitChangesViewState.hasBeenUsed()) return false
  const current = commitChangesViewState.payload.get() ?? commitChangesViewState.lastShown()
  return current === null || current.providerId !== providerId || current.commitRef !== commitRef
}

export interface CommitChangesFollowerOptions {
  providerId: string
  /** Fetch + assemble the payload for a graph commit; null → leave the view as is. */
  build: (commitRef: string) => Promise<ShowCommitChangesPayload | null>
  /** Push the payload through the `_workbench.showCommitChanges` bridge. */
  apply: (payload: ShowCommitChangesPayload) => Promise<unknown>
  /** Shared latest-wins sequence: pass the editor's click-path counter so a
   *  deliberate click supersedes a follow still in flight (and vice versa),
   *  never landing stale content over a newer selection. */
  seq?: { current: number }
  /** Optional pending surface for the follow fetch (skeleton + row spinner). */
  pendingActivity?: IPendingActivityService
  pendingSpec?: (commitRef: string) => PendingActivitySpec
  /** Failure hook; the second argument re-runs the same follow. */
  onError?: (error: unknown, retry: () => void) => void
}

/** Returns the follow entry point for a graph editor: call it with the commit
 *  a reveal just selected. The update goes out with `silent: true`. The latest
 *  call wins, so rapid successive reveals can't land out of order, and a ref
 *  already in flight (or already shown) is never fetched twice. */
export function createCommitChangesFollower(
  options: CommitChangesFollowerOptions,
): (commitRef: string) => void {
  const seqState = options.seq ?? { current: 0 }
  // Latched once the view has ever shown a payload: the follower itself clears
  // the payload while fetching, so the gate must not re-close on later follows.
  let engaged = commitChangesViewState.hasBeenUsed()
  let inFlight: { ref: string; seq: number } | null = null
  const follow = (commitRef: string, force = false): void => {
    const current = commitChangesViewState.payload.get()
    if (!engaged) {
      if (current === null && !force && !commitChangesViewState.hasBeenUsed()) return
      engaged = true
    }
    const shown = current ?? (inFlight === null ? commitChangesViewState.lastShown() : null)
    const alreadyShown =
      shown !== null && shown.providerId === options.providerId && shown.commitRef === commitRef
    if (!force && alreadyShown) return
    if (inFlight?.ref === commitRef) return
    const mySeq = ++seqState.current
    inFlight = { ref: commitRef, seq: mySeq }
    const run = (_signal: AbortSignal): Promise<ShowCommitChangesPayload | null> =>
      options.build(commitRef)
    commitChangesViewState.clear()
    void (async () => {
      try {
        const built =
          options.pendingActivity && options.pendingSpec
            ? options.pendingActivity.run(options.pendingSpec(commitRef), run)
            : run(new AbortController().signal)
        const payload = await built
        if (inFlight?.seq === mySeq) inFlight = null
        if (payload === null || mySeq !== seqState.current) return
        await options.apply({ ...payload, silent: true })
      } catch (error) {
        if (inFlight?.seq === mySeq) inFlight = null
        if (isPendingActivityCancelled(error)) return
        if (mySeq !== seqState.current) return
        options.onError?.(error, () => follow(commitRef, true))
      }
    })()
  }
  return follow
}
