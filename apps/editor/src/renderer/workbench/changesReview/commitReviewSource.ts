/*---------------------------------------------------------------------------------------------
 *  Commit review plumbing: names the provider command that returns one changed
 *  file's two revisions for a commit-changes review. Status letters are already
 *  the porcelain/action letters handled by `reviewStatusOf`, so the mapping is
 *  shared with the SCM review.
 *--------------------------------------------------------------------------------------------*/

/** Both revision texts the provider's content command returns for one file. */
export interface CommitFileDiffContent {
  readonly original: string
  readonly modified: string
}

/** Provider command returning both revision texts of one changed file. */
export function commitFileContentCommand(providerId: string): string {
  return `${providerId}-graph.getFileDiffContent`
}
