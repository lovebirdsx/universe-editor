/*---------------------------------------------------------------------------------------------
 *  SessionChangesViewToolbar — the Session Changes view's title-bar actions,
 *  rendered via the view toolbar registry. A list/tree toggle (icon flips with
 *  the current mode) plus the tree-mode collapse/expand-all buttons, mirroring
 *  the SCM CHANGES title toolbar. State is shared with the view body through
 *  sessionChangesViewState.
 *
 *  The leading review button opens a multi-file review tab for the active
 *  session's changes.
 *--------------------------------------------------------------------------------------------*/

import { FileDiff, FolderTree, List } from 'lucide-react'
import {
  ICommandService,
  localize,
  observableValue,
  runWithInvocationModifiers,
  type IObservable,
} from '@universe-editor/platform'
import { useObservable, useOptionalService } from '../useService.js'
import { ChangesTreeCollapseExpandButtons } from '../changesTree/toolbar.js'
import {
  IAcpSessionService,
  type IAcpSession,
} from '../../services/acp/session/acpSessionService.js'
import { OpenChangesReviewAction } from '../../actions/diffActions.js'
import { sessionChangesViewState } from './sessionChangesViewState.js'
import styles from './SessionChangesViewToolbar.module.css'

const EMPTY_SESSION_OBS: IObservable<IAcpSession | undefined> = observableValue(
  'sessionChanges.toolbarEmptySession',
  undefined,
)

const EMPTY_SESSION_ID_OBS: IObservable<string | undefined> = observableValue(
  'sessionChanges.toolbarEmptySessionId',
  undefined,
)

export function SessionChangesViewToolbar() {
  const sessions = useOptionalService(IAcpSessionService)
  const commandService = useOptionalService(ICommandService)
  const session = useObservable(sessions?.activeSession ?? EMPTY_SESSION_OBS)
  const sessionId = useObservable(session?.sessionIdOnAgent ?? EMPTY_SESSION_ID_OBS)
  const viewMode = useObservable(sessionChangesViewState.viewMode)
  const isTree = viewMode === 'tree'
  const reviewTitle = localize('changesReview.open', 'Review Changes')

  return (
    <>
      <button
        type="button"
        className={styles['toolbarBtn']}
        data-testid="session-changes-review"
        data-tooltip={reviewTitle}
        aria-label={reviewTitle}
        disabled={sessionId === undefined}
        onClick={(e) => {
          if (sessionId === undefined || commandService === undefined) return
          runWithInvocationModifiers(e, () => {
            void commandService.executeCommand(OpenChangesReviewAction.ID, {
              kind: 'session',
              sessionId,
            })
          })
        }}
      >
        <FileDiff size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles['toolbarBtn']}
        data-testid="session-changes-toggle-view-mode"
        data-tooltip={
          isTree
            ? localize('acp.changes.viewAsList', 'View as List')
            : localize('acp.changes.viewAsTree', 'View as Tree')
        }
        onClick={() => sessionChangesViewState.setViewMode(isTree ? 'list' : 'tree')}
      >
        {isTree ? (
          <List size={16} strokeWidth={1.75} aria-hidden="true" />
        ) : (
          <FolderTree size={16} strokeWidth={1.75} aria-hidden="true" />
        )}
      </button>
      <ChangesTreeCollapseExpandButtons
        viewMode={viewMode}
        commandPrefix="sessionChanges"
        onCollapseAll={() => sessionChangesViewState.requestCollapseAll()}
        onExpandAll={() => sessionChangesViewState.requestExpandAll()}
      />
    </>
  )
}
